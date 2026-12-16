// stage5-desktop-auth-machine-binding.test.mjs - Backend Stage 5 tests:
// Enforces explicit WEB vs DESKTOP session classification on POST /api/v1/auth/init,
// rejects unregistered, malformed, missing, or revoked machine IDs without WEB/PARTIAL fallback,
// prevents client-field session-type downgrade, and verifies PostgreSQL sessions table invariants.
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

function generateMachinePair(tag = 'd5') {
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

test('Stage 5 Backend: Rejects unregistered/invalid desktop auth and prevents fallback to WEB sessions', async (t) => {
  await import('dotenv/config');
  const baseUrl = process.env.DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/handel_test';
  const tempDbName = `handel_stage5_auth_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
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
  process.env.KMS_LOCAL_SECRET = `s5a_kms_${crypto.randomBytes(16).toString('hex')}`;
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
    const { errorHandler } = await import('../src/api/middleware/error-handler.mjs');

    const app = express();
    app.use(express.json());
    app.use('/api/v1/auth', authRouter);
    app.use('/api/v1/machines', machinesRouter);
    app.use(errorHandler);

    httpServer = http.createServer(app);
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const port = /** @type {import('net').AddressInfo} */ (httpServer.address()).port;
    const apiBase = `http://127.0.0.1:${port}/api/v1`;

    async function createAccount(tag, maxMachines = 2) {
      const email = `${tag}_${Date.now()}_${crypto.randomBytes(2).toString('hex')}@handel-stage5auth.test`;
      const password = 'Stage5Auth!2026';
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

    async function registerMachine(pair) {
      const res = await fetch(`${apiBase}/machines/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          installationId: pair.installationId,
          publicKeyHex: pair.publicKeyHex,
          descriptor: pair.descriptor,
          selfSignature: pair.selfSignature,
        }),
      });
      assert.strictEqual(res.status, 200);
      return res.json();
    }

    async function postInit(body) {
      const res = await fetch(`${apiBase}/auth/init`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: await res.json() };
    }

    await t.test('1. Valid WEB login creates WEB session and valid registered DESKTOP login creates machine-bound DESKTOP session', async () => {
      const acc = await createAccount('web-vs-desk', 5);

      const webRes = await postInit({ email: acc.email, password: acc.password });
      assert.strictEqual(webRes.status, 200);
      assert.strictEqual(webRes.body.status, 'AUTHENTICATED');
      assert.strictEqual(webRes.body.sessionType, 'WEB');

      const webRow = await pool.query('SELECT session_type, machine_id, status FROM sessions WHERE session_id = $1', [webRes.body.sessionId]);
      assert.strictEqual(webRow.rows[0].session_type, 'WEB');
      assert.strictEqual(webRow.rows[0].machine_id, null);
      assert.strictEqual(webRow.rows[0].status, 'AUTHENTICATED');

      const pair = generateMachinePair('desk1');
      const reg = await registerMachine(pair);
      const nonce = crypto.randomBytes(16).toString('hex');
      const deskRes = await postInit({
        email: acc.email,
        password: acc.password,
        machineId: pair.installationId,
        protocolVersion: 2,
        clientNonce: nonce,
        machineProof: buildMachineProof(pair, nonce),
      });
      assert.strictEqual(deskRes.status, 200);
      assert.strictEqual(deskRes.body.status, 'AUTHENTICATED');
      assert.strictEqual(deskRes.body.sessionType, 'MACHINE');

      const deskRow = await pool.query('SELECT session_type, machine_id, status FROM sessions WHERE session_id = $1', [deskRes.body.sessionId]);
      assert.strictEqual(deskRow.rows[0].session_type, 'DESKTOP');
      assert.strictEqual(deskRow.rows[0].machine_id, reg.machineId);
      assert.strictEqual(deskRow.rows[0].status, 'AUTHENTICATED');
    });

    await t.test('2. Unregistered, malformed, missing-for-desktop, revoked, and untrusted downgrade attempts create ZERO sessions', async () => {
      const acc = await createAccount('reject-all', 2);

      // Unregistered machineId -> 403 MACHINE_NOT_FOUND
      const unreg = await postInit({
        email: acc.email,
        password: acc.password,
        machineId: `inst_${crypto.randomUUID()}`,
        protocolVersion: 2,
        clientNonce: 'n1',
      });
      assert.strictEqual(unreg.status, 403);
      assert.strictEqual(unreg.body.error.code, 'BE_AUTH_MACHINE_NOT_FOUND');

      // Downgrade attempt: unregistered machineId + sessionType: 'WEB' -> still rejected!
      const downgrade = await postInit({
        email: acc.email,
        password: acc.password,
        machineId: `inst_${crypto.randomUUID()}`,
        sessionType: 'WEB',
        clientType: 'WEB',
      });
      assert.strictEqual(downgrade.status, 403);
      assert.strictEqual(downgrade.body.error.code, 'BE_AUTH_MACHINE_NOT_FOUND');

      // Empty/malformed machineId -> 400 validation failure
      for (const badId of ['', '   ', 'bad id!', 12345]) {
        const badRes = await postInit({
          email: acc.email,
          password: acc.password,
          machineId: badId,
        });
        assert.strictEqual(badRes.status, 400);
      }

      // Missing machineId with DESKTOP intent or machineProof -> 400 validation failure
      const missingIntent = await postInit({
        email: acc.email,
        password: acc.password,
        clientType: 'DESKTOP',
      });
      assert.strictEqual(missingIntent.status, 400);

      const proofNoId = await postInit({
        email: acc.email,
        password: acc.password,
        machineProof: { installationId: 'inst_x', publicKeyHex: '00'.repeat(32), signature: '00'.repeat(64) },
      });
      assert.strictEqual(proofNoId.status, 400);

      // Register a machine, revoke it, then attempt auth without proof -> 403 BE_AUTH_MACHINE_REVOKED
      const revPair = generateMachinePair('rev');
      const revReg = await registerMachine(revPair);
      await pool.query(`UPDATE machines SET status = 'REVOKED', revoked_at = now() WHERE machine_id = $1`, [revReg.machineId]);
      const revAuth = await postInit({
        email: acc.email,
        password: acc.password,
        machineId: revPair.installationId,
      });
      assert.strictEqual(revAuth.status, 403);
      assert.strictEqual(revAuth.body.error.code, 'BE_AUTH_MACHINE_REVOKED');

      const sessCount = await pool.query('SELECT COUNT(*)::int AS cnt FROM sessions WHERE account_id = $1', [acc.accountId]);
      assert.strictEqual(sessCount.rows[0].cnt, 0, 'Failed desktop authentication attempts must leave ZERO sessions in PostgreSQL');
    });

    await t.test('3. Clone detection, invalid signature, and seat limit still reject cleanly without orphan sessions', async () => {
      const acc = await createAccount('clone-and-seat', 1);
      const p1 = generateMachinePair('s1');
      await registerMachine(p1);

      const nonce1 = crypto.randomBytes(16).toString('hex');
      const ok1 = await postInit({
        email: acc.email,
        password: acc.password,
        machineId: p1.installationId,
        protocolVersion: 2,
        clientNonce: nonce1,
        machineProof: buildMachineProof(p1, nonce1),
      });
      assert.strictEqual(ok1.status, 200);

      // Clone public key mismatch -> 403 BE_AUTH_CLONE_SUSPECTED
      const cloneRes = await postInit({
        email: acc.email,
        password: acc.password,
        machineId: p1.installationId,
        protocolVersion: 2,
        clientNonce: 'n-clone',
        machineProof: {
          installationId: p1.installationId,
          publicKeyHex: generateMachinePair('other').publicKeyHex,
          signature: '00'.repeat(64),
        },
      });
      assert.strictEqual(cloneRes.status, 403);
      assert.strictEqual(cloneRes.body.error.code, 'BE_AUTH_CLONE_SUSPECTED');

      // Bad signature -> 403 BE_AUTH_INVALID_SIGNATURE
      const badSigRes = await postInit({
        email: acc.email,
        password: acc.password,
        machineId: p1.installationId,
        protocolVersion: 2,
        clientNonce: 'n-badsig',
        machineProof: {
          installationId: p1.installationId,
          publicKeyHex: p1.publicKeyHex,
          signature: 'ab'.repeat(64),
        },
      });
      assert.strictEqual(badSigRes.status, 403);
      assert.strictEqual(badSigRes.body.error.code, 'BE_AUTH_INVALID_SIGNATURE');

      // 2nd registered machine exceeds 1-seat limit -> 403 SEAT_LIMIT_EXCEEDED
      const p2 = generateMachinePair('s2');
      await registerMachine(p2);
      const nonce2 = crypto.randomBytes(16).toString('hex');
      const seatBlocked = await postInit({
        email: acc.email,
        password: acc.password,
        machineId: p2.installationId,
        protocolVersion: 2,
        clientNonce: nonce2,
        machineProof: buildMachineProof(p2, nonce2),
      });
      assert.strictEqual(seatBlocked.status, 403);
      assert.strictEqual(seatBlocked.body.error.legacyCode, 'SEAT_LIMIT_EXCEEDED');

      const totalSessions = await pool.query('SELECT session_id, session_type, machine_id FROM sessions WHERE account_id = $1', [acc.accountId]);
      assert.strictEqual(totalSessions.rows.length, 1, 'Only the 1 valid DESKTOP session should exist');
      assert.strictEqual(totalSessions.rows[0].session_type, 'DESKTOP');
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
