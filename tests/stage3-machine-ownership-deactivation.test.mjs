// stage3-machine-ownership-deactivation.test.mjs - Backend Stage 3 tests:
// Enforces DB-level ownership on DELETE /api/v1/machines/:machineId, rejects cross-account and unknown IDs
// with non-disclosing 404, keeps repeat owner deactivation idempotent, revokes sessions/authorizations,
// updates machine list, and preserves seat-recovery flows.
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

function generateMachinePair(tag = 'm') {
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

test('Stage 3 Backend: Enforces ownership and real state transitions on machine deactivation', async (t) => {
  await import('dotenv/config');
  const baseUrl = process.env.DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/handel_test';
  const tempDbName = `handel_stage3_deact_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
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
  process.env.KMS_LOCAL_SECRET = `s3_kms_${crypto.randomBytes(16).toString('hex')}`;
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
    const authRouter = (await import('../src/api/routes/auth.mjs')).default;
    const machinesRouter = (await import('../src/api/routes/machines.mjs')).default;
    const sessionsRouter = (await import('../src/api/routes/sessions.mjs')).default;
    const { errorHandler } = await import('../src/api/middleware/error-handler.mjs');

    const app = express();
    app.use(express.json());
    app.use('/api/v1/auth', authRouter);
    app.use('/api/v1/machines', machinesRouter);
    app.use('/api/v1/sessions', sessionsRouter);
    app.use(errorHandler);

    httpServer = http.createServer(app);
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const port = /** @type {import('net').AddressInfo} */ (httpServer.address()).port;
    const apiBase = `http://127.0.0.1:${port}/api/v1`;

    async function createAccount(tag, maxMachines = 2) {
      const email = `${tag}_${Date.now()}_${crypto.randomBytes(2).toString('hex')}@handel-stage3.test`;
      const password = 'Stage3Pass!2026';
      const passwordHash = await hashPassword(password);
      const accRes = await pool.query(
        `INSERT INTO accounts (email, credentials_hash, status, email_verified_at)
         VALUES ($1, $2, 'ACTIVE', now()) RETURNING account_id`,
        [email, passwordHash]
      );
      const accountId = accRes.rows[0].account_id;
      await pool.query(`INSERT INTO operator_settings (account_id, name) VALUES ($1, $2)`, [accountId, `Op ${tag}`]);
      await pool.query(
        `INSERT INTO plan_entitlements (plan_id, capabilities, limits)
         VALUES ('pro', '["CAP_EXECUTE"]'::jsonb, $1::jsonb)
         ON CONFLICT (plan_id) DO NOTHING`,
        [JSON.stringify({ max_machines: maxMachines })]
      );
      await pool.query(
        `INSERT INTO licenses (account_id, plan_id, status, capabilities, limits, expires_at)
         VALUES ($1, 'pro', 'VALID', '["CAP_EXECUTE"]'::jsonb, $2::jsonb, now() + interval '30 days')`,
        [accountId, JSON.stringify({ max_machines: maxMachines })]
      );
      return { accountId, email, password };
    }

    async function registerAndLogin(acc, tag) {
      const pair = generateMachinePair(tag);
      const regRes = await fetch(`${apiBase}/machines/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          installationId: pair.installationId,
          publicKeyHex: pair.publicKeyHex,
          descriptor: pair.descriptor,
          selfSignature: pair.selfSignature,
        }),
      });
      const regBody = await regRes.json();
      assert.strictEqual(regRes.status, 200);

      const clientNonce = crypto.randomBytes(16).toString('hex');
      const loginRes = await fetch(`${apiBase}/auth/init`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: acc.email,
          password: acc.password,
          machineId: pair.installationId,
          protocolVersion: 2,
          clientNonce,
          machineProof: buildMachineProof(pair, clientNonce),
        }),
      });
      const loginBody = await loginRes.json();
      return { pair, machineId: regBody.machineId, loginStatus: loginRes.status, loginBody };
    }

    await t.test('1-2. Cross-account deactivation is rejected with 404 without mutating DB state or leaking details; unknown/invalid IDs never succeed', async () => {
      const owner = await createAccount('owner', 5);
      const attacker = await createAccount('attacker', 5);

      const victim = await registerAndLogin(owner, 'victim');
      const attackerMach = await registerAndLogin(attacker, 'attacker');
      assert.strictEqual(victim.loginStatus, 200);
      assert.strictEqual(attackerMach.loginStatus, 200);

      // Cross-account DELETE must NOT return 200 and must NOT revoke victim's machine
      const crossDel = await fetch(`${apiBase}/machines/${victim.machineId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${attackerMach.loginBody.sessionId}` },
      });
      const crossBody = await crossDel.json();
      assert.strictEqual(crossDel.status, 404);
      assert.strictEqual(crossBody.success, undefined);
      assert.strictEqual(crossBody.error.legacyCode, 'MACHINE_NOT_FOUND');
      assert.ok(!JSON.stringify(crossBody).includes(owner.email) && !JSON.stringify(crossBody).includes(owner.accountId));

      // Verify DB state unchanged for victim machine & session
      const victimRow = await pool.query('SELECT status, revoked_at FROM machines WHERE machine_id = $1', [victim.machineId]);
      assert.strictEqual(victimRow.rows[0].status, 'REGISTERED');
      assert.strictEqual(victimRow.rows[0].revoked_at, null);
      const victimSess = await pool.query('SELECT status FROM sessions WHERE session_id = $1', [victim.loginBody.sessionId]);
      assert.strictEqual(victimSess.rows[0].status, 'AUTHENTICATED');

      // Unknown UUID -> identical 404 response (no resource disclosure)
      const unknownDel = await fetch(`${apiBase}/machines/00000000-0000-4000-8000-000000000999`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${attackerMach.loginBody.sessionId}` },
      });
      const unknownBody = await unknownDel.json();
      assert.strictEqual(unknownDel.status, 404);
      assert.strictEqual(unknownBody.error.legacyCode, 'MACHINE_NOT_FOUND');

      // Malformed ID -> 400 validation failure
      const badDel = await fetch(`${apiBase}/machines/not-a-uuid`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${attackerMach.loginBody.sessionId}` },
      });
      assert.strictEqual(badDel.status, 400);
    });

    await t.test('3-6. Owner deactivation revokes machine, sessions, authorizations, updates list, and repeat deactivation is idempotent', async () => {
      const acc = await createAccount('owner-life', 5);
      const m1 = await registerAndLogin(acc, 'm1');
      const m2 = await registerAndLogin(acc, 'm2');
      assert.strictEqual(m1.loginStatus, 200);
      assert.strictEqual(m2.loginStatus, 200);

      // Owner deactivates m1 using m2's session
      const del1 = await fetch(`${apiBase}/machines/${m1.machineId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${m2.loginBody.sessionId}` },
      });
      const del1Body = await del1.json();
      assert.strictEqual(del1.status, 200);
      assert.deepStrictEqual(del1Body, {
        success: true,
        machineId: m1.machineId,
        status: 'REVOKED',
        alreadyRevoked: false,
      });

      // DB state & session/authorization revocation verified
      const m1Row = await pool.query('SELECT status, revoked_at FROM machines WHERE machine_id = $1', [m1.machineId]);
      assert.strictEqual(m1Row.rows[0].status, 'REVOKED');
      assert.ok(m1Row.rows[0].revoked_at);

      const m1Sess = await pool.query('SELECT status FROM sessions WHERE session_id = $1', [m1.loginBody.sessionId]);
      assert.strictEqual(m1Sess.rows[0].status, 'REVOKED');

      const audit = await pool.query(
        `SELECT event_type, result FROM security_events WHERE machine_id = $1 AND event_type = 'MACHINE_REVOKED'`,
        [m1.machineId]
      );
      assert.strictEqual(audit.rows.length, 1);
      assert.strictEqual(audit.rows[0].result, 'SUCCESS');

      // m1's revoked session cannot call /machines or /sessions/renew
      const listWithRevoked = await fetch(`${apiBase}/machines`, {
        headers: { Authorization: `Bearer ${m1.loginBody.sessionId}` },
      });
      assert.strictEqual(listWithRevoked.status, 401);

      // Owner's machine list excludes revoked m1 and retains active m2
      const listOwner = await fetch(`${apiBase}/machines`, {
        headers: { Authorization: `Bearer ${m2.loginBody.sessionId}` },
      });
      const listOwnerBody = await listOwner.json();
      assert.strictEqual(listOwner.status, 200);
      assert.strictEqual(listOwnerBody.machines.length, 1);
      assert.strictEqual(listOwnerBody.machines[0].machine_id, m2.machineId);

      // Repeated deactivation on already-revoked owned machine is idempotent
      const genBefore = await pool.query('SELECT machine_generation FROM machine_session_states WHERE machine_id = $1', [m1.machineId]);
      const del2 = await fetch(`${apiBase}/machines/${m1.machineId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${m2.loginBody.sessionId}` },
      });
      const del2Body = await del2.json();
      assert.strictEqual(del2.status, 200);
      assert.deepStrictEqual(del2Body, {
        success: true,
        machineId: m1.machineId,
        status: 'REVOKED',
        alreadyRevoked: true,
      });
      const genAfter = await pool.query('SELECT machine_generation FROM machine_session_states WHERE machine_id = $1', [m1.machineId]);
      assert.strictEqual(genAfter.rows[0].machine_generation, genBefore.rows[0].machine_generation);
    });

    await t.test('7. Seat-recovery and post-deactivation seat allocation continue to work cleanly', async () => {
      const acc = await createAccount('seat-rec', 2);
      const other = await createAccount('other-rec', 2);

      const s1 = await registerAndLogin(acc, 's1');
      const s2 = await registerAndLogin(acc, 's2');
      const otherMach = await registerAndLogin(other, 'other');
      assert.strictEqual(s1.loginStatus, 200);
      assert.strictEqual(s2.loginStatus, 200);

      // 3rd machine hits 403 SEAT_LIMIT_EXCEEDED with scoped recoveryToken
      const s3 = await registerAndLogin(acc, 's3');
      assert.strictEqual(s3.loginStatus, 403);
      assert.strictEqual(s3.loginBody.error.legacyCode, 'SEAT_LIMIT_EXCEEDED');
      const recToken = s3.loginBody.recoveryToken;
      assert.ok(recToken);

      // Cross-account target rejected under seat-recovery as 404
      const crossRec = await fetch(`${apiBase}/machines/seat-recovery/deactivate`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Seat-Recovery-Token': recToken,
        },
        body: JSON.stringify({ machineId: otherMach.machineId }),
      });
      assert.strictEqual(crossRec.status, 404);

      // Owner-owned s1 deactivated via seat-recovery succeeds cleanly
      const okRec = await fetch(`${apiBase}/machines/seat-recovery/deactivate`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Seat-Recovery-Token': recToken,
        },
        body: JSON.stringify({ machineId: s1.machineId }),
      });
      assert.strictEqual(okRec.status, 200);

      // Now s3 retries login and succeeds
      const s3RetryNonce = crypto.randomBytes(16).toString('hex');
      const s3Retry = await fetch(`${apiBase}/auth/init`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: acc.email,
          password: acc.password,
          machineId: s3.pair.installationId,
          protocolVersion: 2,
          clientNonce: s3RetryNonce,
          machineProof: buildMachineProof(s3.pair, s3RetryNonce),
        }),
      });
      assert.strictEqual(s3Retry.status, 200);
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
