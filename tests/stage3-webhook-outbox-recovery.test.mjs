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

test('Stage 3: Webhook Identity, Authoritative Verification, Outbox DLQ & Replay', async (t) => {
  const { baseUrl, adminUrl, configuredDbName } = getIsolatedAdminConnection();
  const tempDbName = `handel_stage3_test_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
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
    const { handleWebhook, deriveWebhookEventIdentity } = await import('../src/domain/payment/webhook-handler.mjs');
    const { claimNextEvent, completeEvent, processOutboxEvent, computeBackoffMs } = await import('../src/outbox/worker.mjs');
    const { listDeadLetterEvents, replayDeadLetterEvent } = await import('../src/domain/payment/outbox-dlq-service.mjs');
    const { createAdminUser, verifyAdminSession } = await import('../src/admin/service.mjs');
    const { requireAdmin } = await import('../src/admin/routes.mjs');

    async function createAccount(prefix) {
      const res = await pool.query(
        `INSERT INTO accounts (email, credentials_hash, status)
         VALUES ($1, 'hash_test', 'ACTIVE')
         RETURNING account_id, email`,
        [`${prefix}_${crypto.randomUUID().slice(0, 8)}@handel.test`]
      );
      return res.rows[0];
    }

    async function drainAllOutbox() {
      await pool.query("UPDATE outbox_events SET status = 'DELIVERED' WHERE status IN ('PENDING', 'PROCESSING')");
    }

    // --- 1..6: Webhook Identity & Deduplication ---
    await t.test('1-6. Webhook identity: failed->success on same tx_ref, distinct events on same tx, duplicates, cross-provider IDs, deterministic fallback', async () => {
      const acc = await createAccount('wh_id');
      await drainAllOutbox();

      let refVal = null;
      const verifyResults = new Map();
      setProvider({
        async createCheckoutSession(_a, _p, _r, _i, extra) {
          refVal = extra.reference;
          return `https://checkout.flutterwave.com/v3/hosted/pay/${extra.reference}`;
        },
        async verifyTransaction(idOrRef) {
          return verifyResults.get(String(idOrRef));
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

      // 1. Failed attempt then successful retry on the SAME tx_ref
      verifyResults.set('1001', {
        status: 'success',
        data: { id: 1001, tx_ref: refVal, status: 'failed', amount: 10000, currency: 'NGN', meta: { account_id: acc.account_id, plan_id: 'pro' } }
      });
      verifyResults.set('1002', {
        status: 'success',
        data: { id: 1002, tx_ref: refVal, status: 'successful', amount: 10000, currency: 'NGN', meta: { account_id: acc.account_id, plan_id: 'pro' } }
      });

      const failPayload = { event: 'charge.failed', data: { id: 1001, tx_ref: refVal, status: 'failed', meta: { account_id: acc.account_id } } };
      const okPayload = { event: 'charge.completed', data: { id: 1002, tx_ref: refVal, status: 'successful', meta: { account_id: acc.account_id } } };

      const id1 = deriveWebhookEventIdentity('flutterwave', 'charge.failed', failPayload);
      const id2 = deriveWebhookEventIdentity('flutterwave', 'charge.completed', okPayload);
      assert.notStrictEqual(id1.providerEventId, id2.providerEventId);

      const r1 = await handleWebhook('flutterwave', id1.providerEventId, 'charge.failed', acc.account_id, refVal, failPayload);
      const r2 = await handleWebhook('flutterwave', id2.providerEventId, 'charge.completed', acc.account_id, refVal, okPayload);
      assert.strictEqual(r1.success, true);
      assert.strictEqual(r2.success, true, 'Successful retry on same tx_ref must NOT be discarded');

      // Process both outbox events
      for (let i = 0; i < 2; i++) {
        const evt = await claimNextEvent();
        assert.ok(evt);
        const ok = await processOutboxEvent(evt);
        assert.strictEqual(ok, true);
        await completeEvent(evt.event_id, true);
      }

      const subRes = await pool.query("SELECT status FROM subscriptions WHERE account_id = $1 AND status = 'ACTIVE'", [acc.account_id]);
      assert.strictEqual(subRes.rows.length, 1, 'Retry after failed attempt must grant ACTIVE subscription');

      // 2. Two different event IDs referring to the same transaction
      const r2b = await handleWebhook('flutterwave', 'charge.completed:alt_evt_1002', 'charge.completed', acc.account_id, refVal, okPayload);
      assert.strictEqual(r2b.success, true);
      const evtAlt = await claimNextEvent();
      assert.strictEqual(await processOutboxEvent(evtAlt), true);
      await completeEvent(evtAlt.event_id, true);
      const periods = await pool.query('SELECT * FROM subscription_periods WHERE account_id = $1', [acc.account_id]);
      assert.strictEqual(periods.rows.length, 1, 'Distinct event IDs for same tx must still grant only once');

      // 3. Duplicate delivery of same event ID
      const dup = await handleWebhook('flutterwave', id2.providerEventId, 'charge.completed', acc.account_id, refVal, okPayload);
      assert.strictEqual(dup.skipped, true);
      assert.strictEqual(dup.duplicate, true);

      // 4. Same numeric event ID from different providers does NOT collide
      const psEvt = await handleWebhook('paystack', 'charge.success:999', 'charge.success', acc.account_id, 'ref_ps_999', { event: 'charge.success', data: { id: 999, reference: 'ref_ps_999' } });
      const flwEvt = await handleWebhook('flutterwave', 'charge.success:999', 'charge.success', acc.account_id, 'ref_flw_999', { event: 'charge.success', data: { id: 999, tx_ref: 'ref_flw_999' } });
      assert.strictEqual(psEvt.success, true);
      assert.strictEqual(flwEvt.success, true);

      // 5 & 6. Missing event ID uses deterministic fallback across retries
      const noIdBody = JSON.stringify({ event: 'charge.completed', data: { tx_ref: 'ref_no_id_1', amount: 10000 } });
      const fb1 = deriveWebhookEventIdentity('flutterwave', 'charge.completed', JSON.parse(noIdBody), noIdBody);
      const fb2 = deriveWebhookEventIdentity('flutterwave', 'charge.completed', JSON.parse(noIdBody), noIdBody);
      assert.strictEqual(fb1.isFallback, true);
      assert.strictEqual(fb1.providerEventId, fb2.providerEventId);
      assert.ok(fb1.providerEventId.startsWith('fb_'));

      await drainAllOutbox();
    });

    // --- 7..16: Authoritative Verification ---
    await t.test('7-16. Authoritative verification: forged webhooks, timeout, 503, pending, mismatch, Paystack & FLW', async () => {
      const acc = await createAccount('auth_ver');
      await drainAllOutbox();

      let currentVerifyFn = null;
      setProvider({
        async createCheckoutSession(_a, _p, _r, _i, extra) {
          return `https://checkout.paystack.com/${extra.reference}`;
        },
        async verifyTransaction(idOrRef) {
          return currentVerifyFn(idOrRef);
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

      // 7. Forged successful webhook where provider says failed
      currentVerifyFn = async () => ({
        status: true,
        data: { id: 2001, domain: 'test', status: 'failed', reference: chk.reference, amount: 1000000, currency: 'NGN', metadata: { account_id: acc.account_id } }
      });
      await handleWebhook('paystack', 'charge.success:2001', 'charge.success', acc.account_id, chk.reference, {
        event: 'charge.success',
        data: { id: 2001, reference: chk.reference, amount: 1000000, currency: 'NGN', metadata: { account_id: acc.account_id, plan_id: 'pro' } }
      });
      let evt = await claimNextEvent();
      assert.strictEqual(await processOutboxEvent(evt), true);
      await completeEvent(evt.event_id, true);
      assert.strictEqual((await pool.query('SELECT * FROM subscriptions WHERE account_id = $1', [acc.account_id])).rows.length, 0);

      // 8. Forged successful webhook where provider returns 404 not found -> marked IGNORED, no retry burn
      currentVerifyFn = async () => { throw new Error('Paystack verify API error HTTP_404: Transaction reference not found'); };
      const r404 = await handleWebhook('paystack', 'charge.success:2002', 'charge.success', acc.account_id, 'ref_forged_404', {
        event: 'charge.success',
        data: { id: 2002, reference: 'ref_forged_404', amount: 1000000 }
      });
      evt = await claimNextEvent();
      assert.strictEqual(await processOutboxEvent(evt), true);
      await completeEvent(evt.event_id, true);
      const pe404 = await pool.query('SELECT status FROM payment_events WHERE event_id = $1', [r404.eventId]);
      assert.strictEqual(pe404.rows[0].status, 'IGNORED');

      // 9 & 10. Provider timeout & 503 outage throw transient error (retried via outbox)
      currentVerifyFn = async () => { throw new Error('Paystack verify request timed out after 15000ms'); };
      await handleWebhook('paystack', 'charge.success:2003', 'charge.success', acc.account_id, chk.reference, {
        event: 'charge.success',
        data: { id: 2003, reference: chk.reference }
      });
      evt = await claimNextEvent();
      await assert.rejects(() => processOutboxEvent(evt), /timed out/);
      await completeEvent(evt.event_id, false, 'Paystack verify request timed out');
      const retryRow = await pool.query('SELECT status, attempts, last_error FROM outbox_events WHERE event_id = $1', [evt.event_id]);
      assert.strictEqual(retryRow.rows[0].status, 'PENDING');
      assert.strictEqual(Number(retryRow.rows[0].attempts), 1);
      assert.ok(retryRow.rows[0].last_error.includes('timed out'));

      await drainAllOutbox();

      // 11. Pending transaction remains pending without entitlement
      currentVerifyFn = async () => ({
        status: true,
        data: { id: 2004, domain: 'test', status: 'pending', reference: chk.reference, amount: 1000000, currency: 'NGN', metadata: { account_id: acc.account_id } }
      });
      await handleWebhook('paystack', 'charge.success:2004', 'charge.success', acc.account_id, chk.reference, {
        event: 'charge.success',
        data: { id: 2004, reference: chk.reference }
      });
      evt = await claimNextEvent();
      assert.strictEqual(await processOutboxEvent(evt), true);
      await completeEvent(evt.event_id, true);
      assert.strictEqual((await pool.query('SELECT * FROM subscriptions WHERE account_id = $1', [acc.account_id])).rows.length, 0);

      // 12, 13, 14. Mismatched amount, currency, and reference identity
      currentVerifyFn = async () => ({
        status: true,
        data: { id: 2005, domain: 'test', status: 'success', reference: chk.reference, amount: 500000, currency: 'NGN', metadata: { account_id: acc.account_id } }
      });
      await handleWebhook('paystack', 'charge.success:2005', 'charge.success', acc.account_id, chk.reference, { event: 'charge.success', data: { id: 2005, reference: chk.reference } });
      evt = await claimNextEvent();
      assert.strictEqual(await processOutboxEvent(evt), true);
      await completeEvent(evt.event_id, true);
      assert.strictEqual((await pool.query("SELECT redemption_status FROM payment_transactions WHERE provider_tx_id = '2005'")).rows[0].redemption_status, 'REQUIRES_REVIEW');

      currentVerifyFn = async () => ({
        status: true,
        data: { id: 2006, domain: 'test', status: 'success', reference: chk.reference, amount: 1000000, currency: 'USD', metadata: { account_id: acc.account_id } }
      });
      await handleWebhook('paystack', 'charge.success:2006', 'charge.success', acc.account_id, chk.reference, { event: 'charge.success', data: { id: 2006, reference: chk.reference } });
      evt = await claimNextEvent();
      assert.strictEqual(await processOutboxEvent(evt), true);
      await completeEvent(evt.event_id, true);
      assert.strictEqual((await pool.query("SELECT case_type FROM payment_review_cases rc JOIN payment_transactions pt ON pt.payment_id = rc.payment_id WHERE pt.provider_tx_id = '2006'")).rows[0].case_type, 'CURRENCY_MISMATCH');

      currentVerifyFn = async () => ({
        status: true,
        data: { id: 2007, domain: 'test', status: 'success', reference: 'wrong_ref_999', amount: 1000000, currency: 'NGN', metadata: { account_id: acc.account_id } }
      });
      await handleWebhook('paystack', 'charge.success:2007', 'charge.success', acc.account_id, chk.reference, { event: 'charge.success', data: { id: 2007, reference: chk.reference } });
      evt = await claimNextEvent();
      assert.strictEqual(await processOutboxEvent(evt), true);
      await completeEvent(evt.event_id, true);
      assert.strictEqual((await pool.query("SELECT case_type FROM payment_review_cases rc JOIN payment_transactions pt ON pt.payment_id = rc.payment_id WHERE pt.provider_tx_id = '2007'")).rows[0].case_type, 'PROVIDER_TX_ID_MISMATCH');

      // 15. Correctly verified Paystack transaction via webhook worker
      currentVerifyFn = async () => ({
        status: true,
        data: { id: 2008, domain: 'test', status: 'success', reference: chk.reference, amount: 1000000, currency: 'NGN', metadata: { account_id: acc.account_id, plan_id: 'pro' } }
      });
      await handleWebhook('paystack', 'charge.success:2008', 'charge.success', acc.account_id, chk.reference, { event: 'charge.success', data: { id: 2008, reference: chk.reference } });
      evt = await claimNextEvent();
      assert.strictEqual(await processOutboxEvent(evt), true);
      await completeEvent(evt.event_id, true);
      assert.strictEqual((await pool.query("SELECT redemption_status FROM payment_transactions WHERE provider_tx_id = '2008'")).rows[0].redemption_status, 'REDEEMED');

      // Drain any post-redemption outbox events from step 15 before claiming step 16's webhook
      await drainAllOutbox();

      // 16. Correctly verified Flutterwave transaction via webhook worker
      const accFlw = await createAccount('flw_wh');
      const chkFlw = await createCheckoutSnapshot({
        accountId: accFlw.account_id,
        planId: 'pro',
        billingInterval: 'monthly',
        returnUrl: 'https://app.handel.test/return',
        idempotencyKey: `idem-${crypto.randomUUID()}`,
        providerName: 'flutterwave'
      });
      currentVerifyFn = async () => ({
        status: 'success',
        data: { id: 3001, tx_ref: chkFlw.reference, flw_ref: 'FLW-3001', status: 'successful', amount: 10000, currency: 'NGN', meta: { account_id: accFlw.account_id, plan_id: 'pro' } }
      });
      await handleWebhook('flutterwave', 'charge.completed:3001', 'charge.completed', accFlw.account_id, chkFlw.reference, { event: 'charge.completed', data: { id: 3001, tx_ref: chkFlw.reference, flw_ref: 'FLW-3001', status: 'successful' } });
      evt = await claimNextEvent();
      assert.strictEqual(await processOutboxEvent(evt), true);
      await completeEvent(evt.event_id, true);
      assert.strictEqual((await pool.query("SELECT redemption_status FROM payment_transactions WHERE provider_tx_id = '3001'")).rows[0].redemption_status, 'REDEEMED');

      await drainAllOutbox();
    });

    // --- 17..20: Accountless Webhook Handling ---
    await t.test('17-20. Accountless webhooks: accepted durably, unrelated ignored, unattributed genuine payment sent to review', async () => {
      await drainAllOutbox();

      // 17 & 18. Accountless unrelated event (e.g. transfer.success) accepted & marked IGNORED
      const unrelated = await handleWebhook('paystack', 'transfer.success:4001', 'transfer.success', null, 'trf_4001', {
        event: 'transfer.success',
        data: { id: 4001, amount: 50000 }
      });
      assert.strictEqual(unrelated.success, true);
      let evt = await claimNextEvent();
      assert.strictEqual(await processOutboxEvent(evt), true);
      await completeEvent(evt.event_id, true);
      assert.strictEqual((await pool.query('SELECT status FROM payment_events WHERE event_id = $1', [unrelated.eventId])).rows[0].status, 'IGNORED');

      // 19 & 20. Genuine payment without resolvable accountId is preserved for review (never lost)
      setProvider({
        async verifyTransaction() {
          return {
            status: true,
            data: { id: 4002, domain: 'test', status: 'success', reference: 'ext_ref_no_account', amount: 1000000, currency: 'NGN', metadata: { plan_id: 'pro' } }
          };
        }
      });
      const unattrib = await handleWebhook('paystack', 'charge.success:4002', 'charge.success', null, 'ext_ref_no_account', {
        event: 'charge.success',
        data: { id: 4002, reference: 'ext_ref_no_account' }
      });
      assert.strictEqual(unattrib.success, true);
      evt = await claimNextEvent();
      assert.strictEqual(await processOutboxEvent(evt), true);
      await completeEvent(evt.event_id, true);

      const pt = await pool.query("SELECT * FROM payment_transactions WHERE provider_tx_id = '4002'");
      assert.strictEqual(pt.rows.length, 1);
      assert.strictEqual(pt.rows[0].redemption_status, 'REQUIRES_REVIEW');
      const rc = await pool.query('SELECT case_type FROM payment_review_cases WHERE payment_id = $1', [pt.rows[0].payment_id]);
      assert.strictEqual(rc.rows[0].case_type, 'UNATTRIBUTED_PAYMENT');

      await drainAllOutbox();
    });

    // --- 21..30: Outbox Recovery, Backoff, Lease Recovery, Admin DLQ & Replay ---
    await t.test('21-30. Outbox transient retry, backoff, lease recovery, DEAD_LETTERED, admin RBAC, and safe replay', async () => {
      const acc = await createAccount('dlq');
      await drainAllOutbox();

      const adminId = await createAdminUser(`dlq_admin_${Date.now()}@handel.test`, 'AdminPass123!', 'SUPER_ADMIN');
      const supportId = await createAdminUser(`dlq_support_${Date.now()}@handel.test`, 'AdminPass123!', 'SUPPORT');

      let refVal = null;
      let shouldFailVerify = true;
      setProvider({
        async createCheckoutSession(_a, _p, _r, _i, extra) {
          refVal = extra.reference;
          return `https://checkout.paystack.com/${extra.reference}`;
        },
        async verifyTransaction() {
          if (shouldFailVerify) {
            throw new Error('Paystack verify API error HTTP_503: Service Unavailable Bearer sk_live_secretleak');
          }
          return {
            status: true,
            data: { id: 5001, domain: 'test', status: 'success', reference: refVal, amount: 1000000, currency: 'NGN', metadata: { account_id: acc.account_id, plan_id: 'pro' } }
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

      const wh = await handleWebhook('paystack', 'charge.success:5001', 'charge.success', acc.account_id, chk.reference, {
        event: 'charge.success',
        data: { id: 5001, reference: chk.reference }
      });

      // 22. Verify exponential backoff bounds
      const b0 = computeBackoffMs(0);
      const b1 = computeBackoffMs(1);
      assert.ok(b0 >= 48000 && b0 <= 72000, `Attempt 0 backoff ~60s, got ${b0}`);
      assert.ok(b1 >= 96000 && b1 <= 144000, `Attempt 1 backoff ~120s, got ${b1}`);

      // 23. Simulate worker crash (expired lease) -> claimNextEvent reclaims it
      const firstClaim = await claimNextEvent();
      assert.ok(firstClaim);
      await pool.query("UPDATE outbox_events SET lease_expires_at = now() - interval '10 seconds' WHERE event_id = $1", [firstClaim.event_id]);
      const reclaimed = await claimNextEvent();
      assert.strictEqual(reclaimed.event_id, firstClaim.event_id, 'Expired lease must be recoverable after restart');

      // 21, 24, 25. Exhaust 5 retries -> transitions to DEAD_LETTERED with sanitized last_error
      for (let attempt = 0; attempt < 5; attempt++) {
        await pool.query("UPDATE outbox_events SET next_attempt_at = now() - interval '1 second' WHERE event_id = $1", [wh.eventId ? firstClaim.event_id : firstClaim.event_id]);
        const c = attempt === 0 ? reclaimed : await claimNextEvent();
        assert.ok(c);
        await assert.rejects(() => processOutboxEvent(c));
        await completeEvent(c.event_id, false, 'Paystack verify API error HTTP_503: Service Unavailable Bearer sk_live_secretleak');
      }

      const deadRow = (await pool.query('SELECT * FROM outbox_events WHERE event_id = $1', [firstClaim.event_id])).rows[0];
      assert.strictEqual(deadRow.status, 'DEAD_LETTERED');
      assert.strictEqual(Number(deadRow.attempts), 5);
      assert.ok(deadRow.dead_lettered_at);
      assert.ok(deadRow.last_error.includes('HTTP_503'));
      assert.ok(!deadRow.last_error.includes('sk_live_secretleak'), 'Secret must be redacted from last_error');

      // 26. Authorized admin can inspect dead letters
      const dlqList = await listDeadLetterEvents();
      const found = dlqList.find((e) => e.eventId === firstClaim.event_id);
      assert.ok(found);
      assert.strictEqual(found.provider, 'paystack');
      assert.strictEqual(found.checkoutReference, chk.reference);
      assert.strictEqual(found.status, 'DEAD_LETTERED');

      // 27. Unauthorized / insufficient role rejected by requireAdmin middleware
      const supportSess = (await pool.query("INSERT INTO admin_sessions (admin_id, expires_at) VALUES ($1, now() + interval '1 hour') RETURNING session_id", [supportId])).rows[0].session_id;
      const superSess = (await pool.query("INSERT INTO admin_sessions (admin_id, expires_at) VALUES ($1, now() + interval '1 hour') RETURNING session_id", [adminId])).rows[0].session_id;

      await assert.rejects(() => verifyAdminSession(null, 'SUPPORT'), (e) => e.status === 401);
      await assert.rejects(() => verifyAdminSession(`Bearer ${supportSess}`, 'SUPER_ADMIN'), (e) => e.status === 403);
      const verifiedSuper = await verifyAdminSession(`Bearer ${superSess}`, 'SUPER_ADMIN');
      assert.strictEqual(verifiedSuper.adminId, adminId);

      // Verify Express middleware rejects unauthenticated requests
      let mwStatus = null;
      await requireAdmin('SUPPORT')(
        { headers: {} },
        { status(s) { mwStatus = s; return { json() {} }; } },
        () => {}
      );
      assert.strictEqual(mwStatus, 401);

      // 28 & 29. Concurrent replay requests: exactly 1 succeeds and grants once, concurrent second gets 409
      shouldFailVerify = false;
      const [rep1, rep2] = await Promise.allSettled([
        replayDeadLetterEvent(firstClaim.event_id, { adminId }),
        replayDeadLetterEvent(firstClaim.event_id, { adminId })
      ]);
      const fulfilled = [rep1, rep2].filter((r) => r.status === 'fulfilled');
      const rejected = [rep1, rep2].filter((r) => r.status === 'rejected');
      assert.strictEqual(fulfilled.length, 1);
      assert.strictEqual(rejected.length, 1);
      assert.strictEqual(/** @type {any} */ (rejected[0]).reason.code, 'EVENT_NOT_REPLAYABLE');
      assert.strictEqual(/** @type {any} */ (fulfilled[0]).value.replayed, true);
      assert.strictEqual(/** @type {any} */ (fulfilled[0]).value.status, 'DELIVERED');

      // 30. Replaying an already DELIVERED event is rejected with 409 and never re-grants
      await assert.rejects(
        () => replayDeadLetterEvent(firstClaim.event_id, { adminId }),
        (err) => err.code === 'EVENT_NOT_REPLAYABLE' && err.status === 409
      );
      assert.strictEqual((await pool.query('SELECT * FROM subscription_periods WHERE account_id = $1', [acc.account_id])).rows.length, 1);

      await drainAllOutbox();
    });

    // --- 31..36: Event Ordering & Financial Invariants ---
    await t.test('31-36. Event ordering (success then stale fail, fail then success) & replay under/over/dup invariants', async () => {
      const acc = await createAccount('ordering');
      await drainAllOutbox();

      let currentVerifyFn = null;
      setProvider({
        async createCheckoutSession(_a, _p, _r, _i, extra) {
          return `https://checkout.paystack.com/${extra.reference}`;
        },
        async verifyTransaction(idOrRef) {
          return currentVerifyFn(idOrRef);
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

      // 31 & 33. Success event followed by stale failure on an earlier attempt
      currentVerifyFn = async (id) => {
        if (String(id) === '7002') {
          return { status: true, data: { id: 7002, domain: 'test', status: 'success', reference: chk.reference, amount: 1000000, currency: 'NGN', metadata: { account_id: acc.account_id, plan_id: 'pro' } } };
        }
        return { status: true, data: { id: 7001, domain: 'test', status: 'failed', reference: chk.reference, amount: 1000000, currency: 'NGN', metadata: { account_id: acc.account_id, plan_id: 'pro' } } };
      };

      await handleWebhook('paystack', 'charge.success:7002', 'charge.success', acc.account_id, chk.reference, { event: 'charge.success', data: { id: 7002, reference: chk.reference } });
      await handleWebhook('paystack', 'charge.failed:7001', 'charge.failed', acc.account_id, chk.reference, { event: 'charge.failed', data: { id: 7001, reference: chk.reference } });

      for (let i = 0; i < 2; i++) {
        const evt = await claimNextEvent();
        assert.strictEqual(await processOutboxEvent(evt), true);
        await completeEvent(evt.event_id, true);
      }

      const subRow = (await pool.query('SELECT status FROM subscriptions WHERE account_id = $1', [acc.account_id])).rows[0];
      assert.strictEqual(subRow.status, 'ACTIVE', 'Stale failure webhook must NOT reverse ACTIVE subscription to PAST_DUE');
      const sessRow = (await pool.query('SELECT status FROM checkout_sessions WHERE session_id = $1', [chk.sessionId])).rows[0];
      assert.strictEqual(sessRow.status, 'SUCCEEDED', 'Stale failure must NOT regress SUCCEEDED checkout session');

      // 34. Underpayment remains blocked even after dead-letter replay
      const accUnder = await createAccount('dlq_under');
      const chkUnder = await createCheckoutSnapshot({
        accountId: accUnder.account_id,
        planId: 'pro',
        billingInterval: 'monthly',
        returnUrl: 'https://app.handel.test/return',
        idempotencyKey: `idem-${crypto.randomUUID()}`,
        providerName: 'paystack'
      });
      currentVerifyFn = async () => ({
        status: true,
        data: { id: 7003, domain: 'test', status: 'success', reference: chkUnder.reference, amount: 400000, currency: 'NGN', metadata: { account_id: accUnder.account_id, plan_id: 'pro' } }
      });
      const adminId = (await pool.query("SELECT admin_id FROM admin_users LIMIT 1")).rows[0].admin_id;
      const dlqUnderRes = await pool.query(
        `INSERT INTO outbox_events (event_type, payload, idempotency_key, status, attempts, last_error, dead_lettered_at)
         VALUES ('charge.success', $1, $2, 'DEAD_LETTERED', 5, 'Temporary timeout', now())
         RETURNING event_id`,
        [JSON.stringify({ _provider: 'paystack', event: 'charge.success', data: { id: 7003, reference: chkUnder.reference } }), `webhook:paystack:under:${Date.now()}`]
      );
      await replayDeadLetterEvent(dlqUnderRes.rows[0].event_id, { adminId });
      assert.strictEqual((await pool.query('SELECT * FROM subscriptions WHERE account_id = $1', [accUnder.account_id])).rows.length, 0);
      assert.strictEqual((await pool.query("SELECT redemption_status FROM payment_transactions WHERE provider_tx_id = '7003'")).rows[0].redemption_status, 'REQUIRES_REVIEW');

      // 35. Overpayment grants original entitlement after replay & opens OVERPAID review case
      const accOver = await createAccount('dlq_over');
      const chkOver = await createCheckoutSnapshot({
        accountId: accOver.account_id,
        planId: 'pro',
        billingInterval: 'monthly',
        returnUrl: 'https://app.handel.test/return',
        idempotencyKey: `idem-${crypto.randomUUID()}`,
        providerName: 'paystack'
      });
      currentVerifyFn = async () => ({
        status: true,
        data: { id: 7004, domain: 'test', status: 'success', reference: chkOver.reference, amount: 1500000, currency: 'NGN', metadata: { account_id: accOver.account_id, plan_id: 'pro' } }
      });
      const dlqOverRes = await pool.query(
        `INSERT INTO outbox_events (event_type, payload, idempotency_key, status, attempts, last_error, dead_lettered_at)
         VALUES ('charge.success', $1, $2, 'DEAD_LETTERED', 5, 'Temporary timeout', now())
         RETURNING event_id`,
        [JSON.stringify({ _provider: 'paystack', event: 'charge.success', data: { id: 7004, reference: chkOver.reference } }), `webhook:paystack:over:${Date.now()}`]
      );
      await replayDeadLetterEvent(dlqOverRes.rows[0].event_id, { adminId });
      assert.strictEqual((await pool.query("SELECT redemption_status FROM payment_transactions WHERE provider_tx_id = '7004'")).rows[0].redemption_status, 'REDEEMED');
      assert.strictEqual((await pool.query("SELECT case_type FROM payment_review_cases rc JOIN payment_transactions pt ON pt.payment_id = rc.payment_id WHERE pt.provider_tx_id = '7004'")).rows[0].case_type, 'OVERPAID');

      // 36. Duplicate successful payment on same checkout via replay stays recorded and does not double-grant
      currentVerifyFn = async () => ({
        status: true,
        data: { id: 7005, domain: 'test', status: 'success', reference: chkOver.reference, amount: 1000000, currency: 'NGN', metadata: { account_id: accOver.account_id, plan_id: 'pro' } }
      });
      const dlqDupRes = await pool.query(
        `INSERT INTO outbox_events (event_type, payload, idempotency_key, status, attempts, last_error, dead_lettered_at)
         VALUES ('charge.success', $1, $2, 'DEAD_LETTERED', 5, 'Temporary timeout', now())
         RETURNING event_id`,
        [JSON.stringify({ _provider: 'paystack', event: 'charge.success', data: { id: 7005, reference: chkOver.reference } }), `webhook:paystack:dup:${Date.now()}`]
      );
      await replayDeadLetterEvent(dlqDupRes.rows[0].event_id, { adminId });
      assert.strictEqual((await pool.query("SELECT redemption_status FROM payment_transactions WHERE provider_tx_id = '7005'")).rows[0].redemption_status, 'REQUIRES_REVIEW');
      assert.strictEqual((await pool.query('SELECT * FROM subscription_periods WHERE account_id = $1', [accOver.account_id])).rows.length, 1);

      await drainAllOutbox();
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
