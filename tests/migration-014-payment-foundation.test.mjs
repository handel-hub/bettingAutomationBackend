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
    throw new Error(`ABORT: Refusing to run disposable DB migration test against non-local host "${parsed.hostname}".`);
  }

  const configuredDbName = parsed.pathname.replace(/^\//, '');
  const adminUrl = new URL(baseUrl);
  adminUrl.pathname = '/postgres';

  return { baseUrl, adminUrl: adminUrl.toString(), configuredDbName };
}

test('Migration 014: additive payment foundation on isolated disposable PostgreSQL database', async (t) => {
  const { baseUrl, adminUrl, configuredDbName } = getIsolatedAdminConnection();
  const tempDbName = `handel_stage1_test_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

  if (tempDbName === configuredDbName) {
    throw new Error('ABORT: Generated test database name collided with configured database.');
  }

  const adminClient = new pg.Client({ connectionString: adminUrl });
  await adminClient.connect();

  let dbCreated = false;
  let testClient = null;

  try {
    await adminClient.query(`CREATE DATABASE "${tempDbName}"`);
    dbCreated = true;

    const testUrl = new URL(baseUrl);
    testUrl.pathname = `/${tempDbName}`;
    testClient = new pg.Client({ connectionString: testUrl.toString() });
    await testClient.connect();

    const migrationFiles = fs.readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith('.sql'))
      .sort();

    const pre014Files = migrationFiles.filter((f) => f < '014_');
    assert.ok(pre014Files.includes('013_checkout_sessions_and_refunds.sql'), 'Expected migrations 001..013');
    assert.ok(migrationFiles.includes('014_payment_foundation.sql'), 'Expected migration 014');

    // 1. Apply migrations 001..013
    for (const file of pre014Files) {
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
      await testClient.query('BEGIN');
      await testClient.query(sql);
      await testClient.query('COMMIT');
    }

    // 2. Seed existing pre-014 records across all affected tables
    const accRes = await testClient.query(`
      INSERT INTO accounts (email, credentials_hash, status)
      VALUES ('legacy_user@handel.test', 'hash_123', 'ACTIVE')
      RETURNING account_id
    `);
    const accountId = accRes.rows[0].account_id;

    const adminRes = await testClient.query(`
      INSERT INTO admin_users (email, credentials_hash, role, mfa_secret)
      VALUES ('admin@handel.test', 'hash_admin', 'SUPER_ADMIN', 'JBSWY3DPEHPK3PXP')
      RETURNING admin_id
    `);
    const adminId = adminRes.rows[0].admin_id;

    const sessRes = await testClient.query(`
      INSERT INTO checkout_sessions (account_id, plan_id, billing_interval, idempotency_key, provider, reference, status, action)
      VALUES ($1, 'pro', 'monthly', 'legacy-idem-1', 'flutterwave', 'flw_legacy_ref_1', 'REQUIRES_ACTION', '{"kind":"redirect","url":"https://example.com"}'::jsonb)
      RETURNING session_id
    `, [accountId]);
    const legacySessionId = sessRes.rows[0].session_id;

    const subRes = await testClient.query(`
      INSERT INTO subscriptions (account_id, provider_subscription_id, plan_id, status, current_period_start, current_period_end)
      VALUES ($1, 'sub-legacy-1', 'pro', 'ACTIVE', now(), now() + interval '30 days')
      RETURNING subscription_id
    `, [accountId]);
    const legacySubId = subRes.rows[0].subscription_id;

    await testClient.query(`
      INSERT INTO invoices (id, account_id, reference, amount, currency, status, paid_at)
      VALUES ('inv-legacy-1', $1, 'flw_legacy_ref_1', 10000.00, 'NGN', 'Paid', now())
    `, [accountId]);

    await testClient.query(`
      INSERT INTO payment_events (provider_event_id, provider, event_type, account_id, idempotency_key, status)
      VALUES ('evt-legacy-1', 'flutterwave', 'charge.completed', $1, 'flw_legacy_ref_1', 'RECEIVED')
    `, [accountId]);

    await testClient.query(`
      INSERT INTO outbox_events (event_type, payload, idempotency_key, status)
      VALUES ('charge.completed', '{"legacy":true}'::jsonb, 'flw_legacy_ref_1', 'PENDING')
    `);

    await testClient.query(`
      INSERT INTO refund_requests (invoice_id, account_id, reason, status)
      VALUES ('inv-legacy-1', $1, 'Legacy request', 'requested')
    `, [accountId]);

    // 3. Apply 014_payment_foundation.sql inside a transaction just like migrations/runner.mjs
    const sql014 = fs.readFileSync(path.join(MIGRATIONS_DIR, '014_payment_foundation.sql'), 'utf8');
    await testClient.query('BEGIN');
    await testClient.query(sql014);
    await testClient.query('COMMIT');

    // 4. Verify historical rows remain intact without fabricated values
    const chkLegacy = await testClient.query('SELECT * FROM checkout_sessions WHERE session_id = $1', [legacySessionId]);
    assert.strictEqual(chkLegacy.rows.length, 1);
    assert.strictEqual(chkLegacy.rows[0].expected_amount_minor, null, 'Historical expected_amount_minor must remain NULL');
    assert.strictEqual(chkLegacy.rows[0].currency, null, 'Historical currency must remain NULL');

    const subLegacy = await testClient.query('SELECT * FROM subscriptions WHERE subscription_id = $1', [legacySubId]);
    assert.strictEqual(subLegacy.rows.length, 1);
    assert.strictEqual(subLegacy.rows[0].billing_interval, null, 'Historical billing_interval must remain NULL rather than fabricated');
    assert.strictEqual(subLegacy.rows[0].provider_subscription_id, 'sub-legacy-1');

    const invLegacy = await testClient.query('SELECT * FROM invoices WHERE id = $1', ['inv-legacy-1']);
    assert.strictEqual(invLegacy.rows.length, 1);
    assert.strictEqual(Number(invLegacy.rows[0].amount), 10000);
    assert.strictEqual(invLegacy.rows[0].payment_id, null);

    // 5. Verify all 7 new tables exist
    const tablesRes = await testClient.query(`
      SELECT tablename FROM pg_tables
      WHERE schemaname = 'public'
        AND tablename = ANY($1::text[])
    `, [[
      'payment_transactions',
      'subscription_periods',
      'refunds',
      'payment_disputes',
      'payment_review_cases',
      'reconciliation_runs',
      'reconciliation_discrepancies'
    ]]);
    assert.strictEqual(tablesRes.rows.length, 7);

    // 6. Verify foreign keys point to exact expected targets
    const fkRes = await testClient.query(`
      SELECT tc.table_name, kcu.column_name, ccu.table_name AS foreign_table, ccu.column_name AS foreign_column
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
      JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
      WHERE tc.constraint_type = 'FOREIGN KEY'
        AND tc.table_name IN ('payment_transactions', 'subscription_periods', 'refunds', 'payment_disputes', 'payment_review_cases', 'reconciliation_discrepancies', 'invoices', 'subscriptions', 'outbox_events')
    `);
    const fkSet = new Set(fkRes.rows.map((r) => `${r.table_name}.${r.column_name}->${r.foreign_table}.${r.foreign_column}`));
    for (const expectedFk of [
      'payment_transactions.checkout_session_id->checkout_sessions.session_id',
      'payment_transactions.account_id->accounts.account_id',
      'subscription_periods.subscription_id->subscriptions.subscription_id',
      'subscription_periods.payment_id->payment_transactions.payment_id',
      'refunds.payment_id->payment_transactions.payment_id',
      'refunds.invoice_id->invoices.id',
      'refunds.refund_request_id->refund_requests.request_id',
      'payment_disputes.payment_id->payment_transactions.payment_id',
      'payment_review_cases.payment_id->payment_transactions.payment_id',
      'payment_review_cases.assigned_to->admin_users.admin_id',
      'reconciliation_discrepancies.run_id->reconciliation_runs.run_id',
      'invoices.payment_id->payment_transactions.payment_id',
      'subscriptions.latest_payment_id->payment_transactions.payment_id',
      'outbox_events.replayed_by->admin_users.admin_id'
    ]) {
      assert.ok(fkSet.has(expectedFk), `Missing expected FK: ${expectedFk}`);
    }

    // 7. Verify UNIQUE(provider, provider_tx_id) rejects duplicate provider transactions
    //    while allowing same checkout_reference and same tx id across different providers
    const pay1Res = await testClient.query(`
      INSERT INTO payment_transactions (
        provider, provider_tx_id, provider_reference, checkout_session_id, account_id,
        plan_id, billing_interval, expected_amount_minor, paid_amount_minor, currency,
        financial_status, redemption_status
      ) VALUES (
        'paystack', 'tx_1001', 'shared_ref_1', $1, $2,
        'pro', 'monthly', 1000000, 1000000, 'NGN',
        'CONFIRMED', 'PENDING_REDEMPTION'
      ) RETURNING payment_id
    `, [legacySessionId, accountId]);
    const pay1Id = pay1Res.rows[0].payment_id;

    await assert.rejects(
      () => testClient.query(`
        INSERT INTO payment_transactions (
          provider, provider_tx_id, provider_reference, paid_amount_minor, currency, financial_status
        ) VALUES ('paystack', 'tx_1001', 'other_ref', 1000000, 'NGN', 'CONFIRMED')
      `),
      (err) => err.code === '23505'
    );

    // Same provider_tx_id on a different provider succeeds, and same provider_reference with different tx_id succeeds
    const pay2Res = await testClient.query(`
      INSERT INTO payment_transactions (
        provider, provider_tx_id, provider_reference, paid_amount_minor, currency, financial_status
      ) VALUES ('flutterwave', 'tx_1001', 'shared_ref_1', 1000000, 'NGN', 'CONFIRMED')
      RETURNING payment_id
    `);
    assert.ok(pay2Res.rows[0].payment_id);

    // 8. Verify multiple payment_events can reference the same checkout_reference when provider_event_id differs,
    //    and payment_events.account_id accepts NULL
    await testClient.query(`
      INSERT INTO payment_events (provider_event_id, provider, event_type, account_id, checkout_reference, idempotency_key, status)
      VALUES
        ('evt_attempt_fail_1', 'flutterwave', 'charge.failed', NULL, 'chk_shared_ref', 'idem_evt_fail_1', 'RECEIVED'),
        ('evt_attempt_ok_2', 'flutterwave', 'charge.completed', $1, 'chk_shared_ref', 'idem_evt_ok_2', 'RECEIVED')
    `, [accountId]);

    await assert.rejects(
      () => testClient.query(`
        INSERT INTO payment_events (provider_event_id, provider, event_type, account_id, idempotency_key, status)
        VALUES ('evt_attempt_ok_2', 'flutterwave', 'charge.completed', $1, 'idem_evt_ok_2_dup', 'RECEIVED')
      `, [accountId]),
      (err) => err.code === '23505'
    );

    // 9. Verify a payment can grant at most one subscription_periods row, while NULL payment_id allows multiple
    await testClient.query(`
      INSERT INTO subscription_periods (subscription_id, account_id, payment_id, plan_id, billing_interval, change_type, period_start, period_end)
      VALUES ($1, $2, $3, 'pro', 'monthly', 'INITIAL', now(), now() + interval '30 days')
    `, [legacySubId, accountId, pay1Id]);

    await assert.rejects(
      () => testClient.query(`
        INSERT INTO subscription_periods (subscription_id, account_id, payment_id, plan_id, billing_interval, change_type, period_start, period_end)
        VALUES ($1, $2, $3, 'pro', 'monthly', 'EXTENSION', now(), now() + interval '60 days')
      `, [legacySubId, accountId, pay1Id]),
      (err) => err.code === '23505'
    );

    await testClient.query(`
      INSERT INTO subscription_periods (subscription_id, account_id, payment_id, plan_id, billing_interval, change_type, period_start, period_end)
      VALUES
        ($1, $2, NULL, 'pro', NULL, 'ADMIN_ADJUSTMENT', now(), now() + interval '35 days'),
        ($1, $2, NULL, 'pro', NULL, 'REVOCATION', now(), now())
    `, [legacySubId, accountId]);

    // 10. Verify nullable subscriptions.provider_subscription_id & existing writer compatibility
    await testClient.query(`
      INSERT INTO subscriptions (account_id, provider_subscription_id, plan_id, status, current_period_start, current_period_end)
      VALUES ($1, NULL, 'starter', 'EXPIRED', now() - interval '60 days', now() - interval '30 days')
    `, [accountId]);

    // Existing webhook-handler ON CONFLICT (provider_event_id) DO NOTHING remains valid
    const legacyConflictRes = await testClient.query(`
      INSERT INTO payment_events (provider_event_id, provider, event_type, account_id, idempotency_key, status)
      VALUES ('evt-legacy-1', 'flutterwave', 'charge.completed', $1, 'new-key-ignored', 'RECEIVED')
      ON CONFLICT (provider_event_id) DO NOTHING
      RETURNING event_id
    `, [accountId]);
    assert.strictEqual(legacyConflictRes.rows.length, 0);

    // Existing billing.mjs checkout_sessions INSERT without new columns remains valid
    const compatSessRes = await testClient.query(`
      INSERT INTO checkout_sessions (
        account_id, plan_id, billing_interval, idempotency_key,
        provider, reference, status, action
      )
      VALUES ($1, 'pro', 'monthly', 'compat-idem-1', 'paystack', 'compat_ref_1', 'REQUIRES_ACTION', '{"kind":"redirect","url":"https://checkout.paystack.com/x"}'::jsonb)
      RETURNING session_id
    `, [accountId]);
    assert.ok(compatSessRes.rows[0].session_id);

    // Verify refunds, disputes, review cases, recon, and outbox_events DDL
    await testClient.query(`
      INSERT INTO payment_review_cases (payment_id, account_id, case_type, assigned_to)
      VALUES ($1, $2, 'UNDERPAID', $3)
    `, [pay1Id, accountId, adminId]);

    await testClient.query(`
      INSERT INTO refunds (payment_id, invoice_id, account_id, provider, idempotency_key, amount_minor, currency)
      VALUES ($1, 'inv-legacy-1', $2, 'paystack', 'ref-idem-1', 1000000, 'NGN')
    `, [pay1Id, accountId]);

    await testClient.query(`
      INSERT INTO payment_disputes (payment_id, account_id, provider, provider_dispute_id, amount_minor, currency, status)
      VALUES ($1, $2, 'paystack', 'dsp_1', 1000000, 'NGN', 'OPEN')
    `, [pay1Id, accountId]);
  } finally {
    if (testClient) {
      await testClient.end().catch(() => {});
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
