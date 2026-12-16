// stage4-pending-deletion-lifecycle.test.mjs - Backend Stage 4 tests:
// Enforces PENDING_DELETION lifecycle across DELETE /api/v1/me, POST /api/v1/auth/init,
// explicit credential-verified cancellation (POST /api/v1/me/cancel-deletion), and scheduled purge
// with financial/audit retention, idempotency, and per-account failure isolation.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { sign } from '../src/crypto/ed25519.mjs';

const require = createRequire(import.meta.url);
const express = require('express');
const pg = require('pg');

function generateMachinePair(tag = 'del') {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pubDer = publicKey.export({ type: 'spki', format: 'der' });
  const publicKeyHex = Buffer.from(pubDer).subarray(-32).toString('hex');
  const installationId = `inst_${crypto.randomUUID()}`;
  const hardwareId = installationId.replace(/^inst_/, '');
  const selfSignature = sign(privateKey, Buffer.from(`REGISTRATION:${hardwareId}`, 'utf8'));
  return {
    installationId,
    hardwareId,
    publicKey,
    privateKey,
    publicKeyHex,
    descriptor: { hardwareId, bindingScope: 'installation', hostname: `HOST-${tag}`, platform: 'win32', arch: 'x64' },
    selfSignature,
  };
}

function buildMachineProof(pair, clientNonce) {
  return {
    installationId: pair.installationId,
    publicKeyHex: pair.publicKeyHex,
    signature: sign(pair.privateKey, Buffer.from(`MACHINE_PROOF:${pair.hardwareId}:${clientNonce}`, 'utf8')),
  };
}

test('Stage 4 Backend: Pending deletion, login block, explicit cancellation, and scheduled purge with retention', async (t) => {
  await import('dotenv/config');
  const baseUrl = process.env.DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/handel_test';
  const tempDbName = `handel_stage4_del_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const adminUrl = new URL(baseUrl);
  const testUrl = new URL(baseUrl);
  testUrl.pathname = `/${tempDbName}`;

  const adminClient = new pg.Client({ connectionString: adminUrl.toString() });
  let httpServer = null;

  await adminClient.connect();
  try {
    await adminClient.query(`CREATE DATABASE "${tempDbName}"`);
  } finally {
    await adminClient.end();
  }

  process.env.DATABASE_URL = testUrl.toString();
  process.env.DB_URL = testUrl.toString();
  process.env.NODE_ENV = 'test';
  process.env.KMS_PROVIDER = 'local';
  process.env.KMS_LOCAL_SECRET = `s4_kms_${crypto.randomBytes(16).toString('hex')}`;
  process.env.AUTH_RATE_LIMIT_MAX = '200';
  process.env.IP_RATE_LIMIT_MAX = '500';

  const setupClient = new pg.Client({ connectionString: testUrl.toString() });
  await setupClient.connect();
  try {
    const migDir = path.resolve(process.cwd(), 'migrations');
    const files = fs.readdirSync(migDir).filter((f) => f.endsWith('.sql')).sort();
    for (const f of files) {
      const sql = fs.readFileSync(path.join(migDir, f), 'utf8');
      await setupClient.query('BEGIN');
      await setupClient.query(sql);
      await setupClient.query('COMMIT');
    }
  } finally {
    await setupClient.end();
  }

  const { getPool, closePool } = await import('../src/persistence/connection.mjs');
  const pool = getPool();

  try {
    const { getKmsAdapter, resetKmsAdapter } = await import('../src/crypto/kms-adapter.mjs');
    resetKmsAdapter();
    await getKmsAdapter().initialize();

    const { hashPassword } = await import('../src/crypto/hashing.mjs');
    const { purgeExpiredAccountDeletions } = await import('../src/jobs/account-deletion-purge.mjs');
    const authRouter = (await import('../src/api/routes/auth.mjs')).default;
    const machinesRouter = (await import('../src/api/routes/machines.mjs')).default;
    const meRouter = (await import('../src/api/routes/me.mjs')).default;
    const { errorHandler } = await import('../src/api/middleware/error-handler.mjs');

    const app = express();
    app.use(express.json());
    app.use('/api/v1/auth', authRouter);
    app.use('/api/v1/machines', machinesRouter);
    app.use('/api/v1/me', meRouter);
    app.use(errorHandler);

    httpServer = http.createServer(app);
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const port = /** @type {import('net').AddressInfo} */ (httpServer.address()).port;
    const apiBase = `http://127.0.0.1:${port}/api/v1`;

    async function createAccount(tag) {
      const email = `${tag}_${Date.now()}_${crypto.randomBytes(2).toString('hex')}@handel-stage4.test`;
      const password = 'Stage4Pass!2026';
      const passwordHash = await hashPassword(password);
      const accRes = await pool.query(
        `INSERT INTO accounts (email, credentials_hash, status, email_verified_at)
         VALUES ($1, $2, 'ACTIVE', now()) RETURNING account_id`,
        [email, passwordHash]
      );
      const accountId = accRes.rows[0].account_id;
      await pool.query(`INSERT INTO operator_settings (account_id, name) VALUES ($1, $2)`, [accountId, `Op ${tag}`]);
      return { accountId, email, password };
    }

    async function loginMachine(acc, tag) {
      const pair = generateMachinePair(tag);
      assert.strictEqual(
        (
          await fetch(`${apiBase}/machines/register`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              installationId: pair.installationId,
              publicKeyHex: pair.publicKeyHex,
              descriptor: pair.descriptor,
              selfSignature: pair.selfSignature,
            }),
          })
        ).status,
        200
      );
      const nonce = crypto.randomBytes(16).toString('hex');
      const res = await fetch(`${apiBase}/auth/init`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: acc.email,
          password: acc.password,
          machineId: pair.installationId,
          protocolVersion: 2,
          clientNonce: nonce,
          machineProof: buildMachineProof(pair, nonce),
        }),
      });
      return { status: res.status, body: await res.json(), pair };
    }

    await t.test('1. DELETE /api/v1/me marks PENDING_DELETION, revokes sessions, blocks normal login, and allows explicit cancellation', async () => {
      const acc = await createAccount('cancel-flow');
      const sess = await loginMachine(acc, 'm1');
      assert.strictEqual(sess.status, 200);

      // Request account deletion
      const delRes = await fetch(`${apiBase}/me`, {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${sess.body.sessionId}`,
        },
        body: JSON.stringify({ password: acc.password }),
      });
      const delBody = await delRes.json();
      assert.strictEqual(delRes.status, 200);
      assert.strictEqual(delBody.deleted, true);
      assert.strictEqual(delBody.accountStatus, 'PENDING_DELETION');
      assert.ok(delBody.deletionScheduledAt);

      // Existing session is immediately revoked
      const meCheck = await fetch(`${apiBase}/me`, {
        headers: { Authorization: `Bearer ${sess.body.sessionId}` },
      });
      assert.strictEqual(meCheck.status, 401);

      // DB shows PENDING_DELETION on BOTH accounts and operator_settings
      const dbState = await pool.query(
        `SELECT a.status, s.account_status, s.deletion_scheduled_at
         FROM accounts a JOIN operator_settings s ON s.account_id = a.account_id
         WHERE a.account_id = $1`,
        [acc.accountId]
      );
      assert.strictEqual(dbState.rows[0].status, 'PENDING_DELETION');
      assert.strictEqual(dbState.rows[0].account_status, 'PENDING_DELETION');

      // Login attempt while pending deletion returns 403 ACCOUNT_PENDING_DELETION with deletionScheduledAt and does NOT auto-cancel
      const blockedLogin = await loginMachine(acc, 'm1-blocked');
      assert.strictEqual(blockedLogin.status, 403);
      assert.strictEqual(blockedLogin.body.error.code, 'ACCOUNT_PENDING_DELETION');
      assert.strictEqual(blockedLogin.body.deletionScheduledAt, new Date(dbState.rows[0].deletion_scheduled_at).toISOString());

      // Wrong password cannot cancel deletion
      const badCancel = await fetch(`${apiBase}/me/cancel-deletion`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: acc.email, password: 'WrongPassword!' }),
      });
      assert.strictEqual(badCancel.status, 401);

      // Explicit credential-verified cancellation restores ACTIVE state while keeping old session revoked
      const cancelRes = await fetch(`${apiBase}/me/cancel-deletion`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: acc.email, password: acc.password }),
      });
      const cancelBody = await cancelRes.json();
      assert.strictEqual(cancelRes.status, 200);
      assert.strictEqual(cancelBody.cancelled, true);
      assert.strictEqual(cancelBody.accountStatus, 'ACTIVE');

      const oldSessStillRevoked = await fetch(`${apiBase}/me`, {
        headers: { Authorization: `Bearer ${sess.body.sessionId}` },
      });
      assert.strictEqual(oldSessStillRevoked.status, 401);

      // Fresh deliberate login now succeeds
      const freshLogin = await loginMachine(acc, 'm1-fresh');
      assert.strictEqual(freshLogin.status, 200);
      assert.strictEqual(freshLogin.body.status, 'AUTHENTICATED');

      // Advancing clock past 14 days must NOT purge the cancelled account
      const after15Days = new Date(Date.now() + 15 * 86400000);
      const sweep = await purgeExpiredAccountDeletions({ now: after15Days });
      assert.ok(!sweep.purgedAccountIds.includes(acc.accountId));
    });

    await t.test('2. Scheduler purges matured deletions transactionally, preserves financial/audit records, isolates failures, and is idempotent', async () => {
      const accOk = await createAccount('purge-ok');
      const accFail = await createAccount('purge-fail');

      const sessOk = await loginMachine(accOk, 'p-ok');
      const sessFail = await loginMachine(accFail, 'p-fail');
      assert.strictEqual(sessOk.status, 200);
      assert.strictEqual(sessFail.status, 200);

      // Record durable financial & invoice records on accOk to verify retention
      await pool.query(
        `INSERT INTO payment_transactions (provider, provider_tx_id, account_id, plan_id, billing_interval, expected_amount_minor, paid_amount_minor, currency, financial_status, verification_status, redemption_status)
         VALUES ('flutterwave', $1, $2, 'pro', 'monthly', 350000, 350000, 'NGN', 'CONFIRMED', 'VERIFIED', 'REDEEMED')`,
        [`tx_ret_${Date.now()}`, accOk.accountId]
      );
      await pool.query(
        `INSERT INTO invoices (id, account_id, reference, amount, amount_minor, currency, status)
         VALUES ($1, $2, $3, 3500, 350000, 'NGN', 'Paid')`,
        [`inv_ret_${Date.now()}`, accOk.accountId, `ref_inv_${Date.now()}`]
      );

      // Schedule deletion for both accounts
      for (const [acc, sess] of [[accOk, sessOk], [accFail, sessFail]]) {
        const res = await fetch(`${apiBase}/me`, {
          method: 'DELETE',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${sess.body.sessionId}`,
          },
          body: JSON.stringify({ password: acc.password }),
        });
        assert.strictEqual(res.status, 200);
      }

      // Immediately (before 14 days), scheduler purges nothing
      const earlyRun = await purgeExpiredAccountDeletions({ now: new Date() });
      assert.strictEqual(earlyRun.purged, 0);

      // Simulate matured 14-day clock + failure on accFail -> accOk still purges cleanly
      const futureNow = new Date(Date.now() + 15 * 86400000);
      const isolatedRun = await purgeExpiredAccountDeletions({
        now: futureNow,
        beforeAccountPurgeHook: async (id) => {
          if (id === accFail.accountId) {
            throw new Error('simulated_per_account_purge_error');
          }
        },
      });
      assert.strictEqual(isolatedRun.purged, 1);
      assert.strictEqual(isolatedRun.failed, 1);
      assert.ok(isolatedRun.purgedAccountIds.includes(accOk.accountId));
      assert.ok(isolatedRun.failedAccountIds.includes(accFail.accountId));

      // Verify accOk anonymized & DELETED, financial & audit records preserved
      const purgedAcc = await pool.query('SELECT status, email, credentials_hash FROM accounts WHERE account_id = $1', [accOk.accountId]);
      assert.strictEqual(purgedAcc.rows[0].status, 'DELETED');
      assert.match(purgedAcc.rows[0].email, /^deleted-.*@deleted\.invalid$/);
      assert.strictEqual(purgedAcc.rows[0].credentials_hash, '!DELETED!');

      const txPreserved = await pool.query('SELECT COUNT(*)::int AS cnt FROM payment_transactions WHERE account_id = $1', [accOk.accountId]);
      assert.strictEqual(txPreserved.rows[0].cnt, 1, 'Financial payment_transactions must be retained');
      const invPreserved = await pool.query('SELECT COUNT(*)::int AS cnt FROM invoices WHERE account_id = $1', [accOk.accountId]);
      assert.strictEqual(invPreserved.rows[0].cnt, 1, 'Invoices must be retained');
      const auditPreserved = await pool.query(
        `SELECT COUNT(*)::int AS cnt FROM security_events WHERE account_id = $1 AND event_type = 'ACCOUNT_DELETED'`,
        [accOk.accountId]
      );
      assert.strictEqual(auditPreserved.rows[0].cnt, 1, 'ACCOUNT_DELETED audit event must be logged');

      // accFail was NOT blocked permanently; next run without error purges it cleanly and is idempotent afterwards
      const secondRun = await purgeExpiredAccountDeletions({ now: futureNow });
      assert.strictEqual(secondRun.purged, 1);
      assert.ok(secondRun.purgedAccountIds.includes(accFail.accountId));

      const repeatRun = await purgeExpiredAccountDeletions({ now: futureNow });
      assert.strictEqual(repeatRun.scanned, 0);
      assert.strictEqual(repeatRun.purged, 0);
    });
  } finally {
    if (httpServer) {
      await new Promise((resolve) => httpServer.close(resolve));
    }
    await closePool();

    const cleanupClient = new pg.Client({ connectionString: adminUrl.toString() });
    await cleanupClient.connect();
    try {
      await cleanupClient.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [tempDbName]
      );
      await cleanupClient.query(`DROP DATABASE IF EXISTS "${tempDbName}"`);
    } finally {
      await cleanupClient.end();
    }
  }
});
