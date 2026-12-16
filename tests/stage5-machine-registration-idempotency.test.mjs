import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { sign } from '../src/crypto/ed25519.mjs';

const require = createRequire(import.meta.url);
const dotenv = require('dotenv');
const pg = require('pg');
const express = require('express');

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

const MIGRATIONS_DIR = path.resolve(process.cwd(), 'migrations');

function generateMachinePair(tag = 'dev') {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const publicKeyHex = spki.subarray(spki.length - 32).toString('hex');
  const rawHardwareId = crypto.randomUUID();
  const installationId = `inst_${rawHardwareId}`;
  const selfSignature = sign(privateKey, Buffer.from(`REGISTRATION:${rawHardwareId}`, 'utf8'));
  return {
    tag,
    privateKey,
    publicKeyHex,
    rawHardwareId,
    installationId,
    selfSignature,
    descriptor: { hardwareId: rawHardwareId, hostname: `host-${tag}`, platform: 'win32', arch: 'x64' },
  };
}

function buildMachineProof(pair, clientNonce) {
  return {
    installationId: pair.installationId,
    publicKeyHex: pair.publicKeyHex,
    signature: sign(pair.privateKey, Buffer.from(`MACHINE_PROOF:${pair.rawHardwareId}:${clientNonce}`, 'utf8')),
    selfSignature: pair.selfSignature,
  };
}

test('Stage 5: Machine Registration Idempotency, Clone Detection, Revocation Preservation & Concurrency', async (t) => {
  const baseUrl = process.env.DATABASE_URL;
  assert.ok(baseUrl, 'DATABASE_URL must be configured');

  const tempDbName = `handel_stage5_reg_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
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
    process.env.KMS_LOCAL_SECRET = `s5_kms_${crypto.randomBytes(24).toString('hex')}`;
    process.env.OTP_HMAC_SECRET = `s5_otp_${crypto.randomBytes(24).toString('hex')}`;
    process.env.DORMANT_MACHINE_THRESHOLD = '1 hour';
    process.env.IP_RATE_LIMIT_MAX = '500';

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

    const { register } = await import('../src/domain/machine/service.mjs');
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

    async function createAccountWithLimit(tag, maxMachines = 5) {
      const email = `${tag}_${Date.now()}_${crypto.randomBytes(2).toString('hex')}@handel-stage5.test`;
      const password = 'Stage5Pass!2026';
      const passwordHash = await hashPassword(password);
      const accRes = await pool.query(
        `INSERT INTO accounts (email, credentials_hash, status, email_verified_at)
         VALUES ($1, $2, 'ACTIVE', now()) RETURNING account_id`,
        [email, passwordHash]
      );
      const accountId = accRes.rows[0].account_id;
      await pool.query(
        `INSERT INTO operator_settings (account_id, name) VALUES ($1, $2)`,
        [accountId, `Op ${tag}`]
      );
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

    async function httpRegister(pair, sessionId = null, overrides = {}) {
      const res = await fetch(`${apiBase}/machines/register`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(sessionId ? { Authorization: `Bearer ${sessionId}` } : {}),
        },
        body: JSON.stringify({
          installationId: pair.installationId,
          publicKeyHex: pair.publicKeyHex,
          descriptor: pair.descriptor,
          selfSignature: pair.selfSignature,
          ...overrides,
        }),
      });
      return { status: res.status, body: await res.json() };
    }

    async function httpLogin(email, password, pair) {
      const clientNonce = crypto.randomBytes(16).toString('hex');
      const res = await fetch(`${apiBase}/auth/init`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email,
          password,
          machineId: pair.installationId,
          protocolVersion: 2,
          clientNonce,
          machineProof: buildMachineProof(pair, clientNonce),
        }),
      });
      return { status: res.status, body: await res.json() };
    }

    await t.test('1-2. First registration and repeated identical registration are idempotent with stable response', async () => {
      const pair = generateMachinePair('repeat-basic');

      const reg1 = await httpRegister(pair);
      assert.strictEqual(reg1.status, 200);
      assert.ok(reg1.body.machineId);
      assert.strictEqual(reg1.body.status, 'REGISTERED');
      assert.ok(reg1.body.signatures && Object.keys(reg1.body.signatures).length > 0, 'Signed control-plane envelope must be included');

      const reg2 = await httpRegister(pair);
      assert.strictEqual(reg2.status, 200);
      assert.strictEqual(reg2.body.machineId, reg1.body.machineId);
      assert.strictEqual(reg2.body.status, 'REGISTERED');
      assert.ok(reg2.body.signatures && Object.keys(reg2.body.signatures).length > 0);

      // Uppercase hex public key should match identically without creating duplicates
      const regUpper = await httpRegister(pair, null, { publicKeyHex: pair.publicKeyHex.toUpperCase() });
      assert.strictEqual(regUpper.status, 200);
      assert.strictEqual(regUpper.body.machineId, reg1.body.machineId);
      assert.strictEqual(regUpper.body.status, 'REGISTERED');

      const dbCount = await pool.query(
        'SELECT machine_id, public_key_hex, status FROM machines WHERE installation_id = $1',
        [pair.installationId]
      );
      assert.strictEqual(dbCount.rows.length, 1);
      assert.strictEqual(dbCount.rows[0].machine_id, reg1.body.machineId);
      assert.strictEqual(dbCount.rows[0].public_key_hex, pair.publicKeyHex);
    });

    await t.test('3. Repeated registration after normal authentication preserves binding and machine identity', async () => {
      const user = await createAccountWithLimit('repeat_after_auth', 5);
      const pair = generateMachinePair('auth-repeat');

      const reg1 = await httpRegister(pair);
      assert.strictEqual(reg1.status, 200);

      const login = await httpLogin(user.email, user.password, pair);
      assert.strictEqual(login.status, 200);
      assert.strictEqual(login.body.status, 'AUTHENTICATED');
      assert.ok(login.body.sessionId);

      // Repeat registration both without and with session token
      const regAnon = await httpRegister(pair);
      assert.strictEqual(regAnon.status, 200);
      assert.strictEqual(regAnon.body.machineId, reg1.body.machineId);
      assert.strictEqual(regAnon.body.status, 'REGISTERED');

      const regAuth = await httpRegister(pair, login.body.sessionId);
      assert.strictEqual(regAuth.status, 200);
      assert.strictEqual(regAuth.body.machineId, reg1.body.machineId);
      assert.strictEqual(regAuth.body.status, 'REGISTERED');

      const dbRows = await pool.query(
        'SELECT machine_id, account_id, status FROM machines WHERE installation_id = $1',
        [pair.installationId]
      );
      assert.strictEqual(dbRows.rows.length, 1);
      assert.strictEqual(dbRows.rows[0].account_id, user.accountId);
    });

    await t.test('4. Re-registration of inactive machine preserves identity and inactive status', async () => {
      const user = await createAccountWithLimit('inactive_preserve', 5);
      const pair = generateMachinePair('inactive-dev');

      const reg1 = await httpRegister(pair);
      assert.strictEqual(reg1.status, 200);
      const login = await httpLogin(user.email, user.password, pair);
      assert.strictEqual(login.status, 200);

      await pool.query(
        "UPDATE machines SET status = 'RE_VERIFICATION_REQUIRED' WHERE machine_id = $1",
        [reg1.body.machineId]
      );

      const regInactiveAnon = await httpRegister(pair);
      assert.strictEqual(regInactiveAnon.status, 200);
      assert.strictEqual(regInactiveAnon.body.machineId, reg1.body.machineId);
      assert.strictEqual(regInactiveAnon.body.status, 'RE_VERIFICATION_REQUIRED');

      const regInactiveAuth = await httpRegister(pair, login.body.sessionId);
      assert.strictEqual(regInactiveAuth.status, 200);
      assert.strictEqual(regInactiveAuth.body.machineId, reg1.body.machineId);
      assert.strictEqual(regInactiveAuth.body.status, 'RE_VERIFICATION_REQUIRED');

      const row = await pool.query('SELECT status FROM machines WHERE machine_id = $1', [reg1.body.machineId]);
      assert.strictEqual(row.rows[0].status, 'RE_VERIFICATION_REQUIRED');
    });

    await t.test('5. Re-registration of REVOKED machine NEVER resets status to active (anonymous or authenticated)', async () => {
      const user = await createAccountWithLimit('revoked_preserve', 5);
      const pair = generateMachinePair('revoked-dev');

      const reg1 = await httpRegister(pair);
      assert.strictEqual(reg1.status, 200);
      const login = await httpLogin(user.email, user.password, pair);
      assert.strictEqual(login.status, 200);

      // Explicitly revoke the machine
      const revRes = await fetch(`${apiBase}/machines/${reg1.body.machineId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${login.body.sessionId}` },
      });
      assert.strictEqual(revRes.status, 200);

      // Anonymous repeat registration preserves REVOKED
      const regRevokedAnon = await httpRegister(pair);
      assert.strictEqual(regRevokedAnon.status, 200);
      assert.strictEqual(regRevokedAnon.body.machineId, reg1.body.machineId);
      assert.strictEqual(regRevokedAnon.body.status, 'REVOKED');

      // Even with a valid operator session token, /machines/register must NOT un-revoke a REVOKED machine
      const partialAuth = await pool.query(
        `INSERT INTO sessions (account_id, session_type, status, renew_after, expires_at)
         VALUES ($1, 'WEB', 'AUTHENTICATED', now() + interval '30 minutes', now() + interval '1 hour')
         RETURNING session_id`,
        [user.accountId]
      );
      const regRevokedAuth = await httpRegister(pair, partialAuth.rows[0].session_id);
      assert.strictEqual(regRevokedAuth.status, 200);
      assert.strictEqual(regRevokedAuth.body.machineId, reg1.body.machineId);
      assert.strictEqual(regRevokedAuth.body.status, 'REVOKED');

      const dbRow = await pool.query(
        'SELECT status, revoked_at FROM machines WHERE machine_id = $1',
        [reg1.body.machineId]
      );
      assert.strictEqual(dbRow.rows[0].status, 'REVOKED');
      assert.ok(dbRow.rows[0].revoked_at, 'revoked_at must remain populated');
    });

    await t.test('6-7. Signature mismatch, malformed input, and clone detection (installationId or publicKeyHex collision)', async () => {
      const genuine = generateMachinePair('genuine');
      const regGenuine = await httpRegister(genuine);
      assert.strictEqual(regGenuine.status, 200);

      // 6a. Wrong signature for genuine key
      const attacker = generateMachinePair('attacker');
      const badSigRes = await httpRegister(genuine, null, {
        selfSignature: attacker.selfSignature,
      });
      assert.strictEqual(badSigRes.status, 403);
      assert.strictEqual(badSigRes.body.error?.code, 'BE_AUTH_INVALID_SIGNATURE');
      assert.strictEqual(badSigRes.body.error?.legacyCode, 'INVALID_SIGNATURE');

      // 6b. Malformed publicKeyHex (non-64 hex) -> 400 INVALID_FORMAT
      const badPubRes = await httpRegister(genuine, null, {
        publicKeyHex: 'not-a-valid-hex-key',
      });
      assert.strictEqual(badPubRes.status, 400);
      assert.strictEqual(badPubRes.body.error?.code, 'BE_VAL_SCHEMA_VIOLATION');
      assert.strictEqual(badPubRes.body.error?.legacyCode, 'INVALID_FORMAT');

      // 6c. Missing required fields -> 400 VALIDATION
      const missingRes = await fetch(`${apiBase}/machines/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ installationId: genuine.installationId }),
      });
      assert.strictEqual(missingRes.status, 400);
      const missingJson = await missingRes.json();
      assert.strictEqual(missingJson.error?.code, 'VALIDATION');

      // 7a. Same installationId with different valid publicKeyHex -> 403 CLONE_SUSPECTED
      const cloneKeySwap = generateMachinePair('clone-key-swap');
      const cloneSwapSig = sign(
        cloneKeySwap.privateKey,
        Buffer.from(`REGISTRATION:${genuine.rawHardwareId}`, 'utf8')
      );
      const cloneSwapRes = await httpRegister(genuine, null, {
        publicKeyHex: cloneKeySwap.publicKeyHex,
        selfSignature: cloneSwapSig,
      });
      assert.strictEqual(cloneSwapRes.status, 403);
      assert.strictEqual(cloneSwapRes.body.error?.code, 'BE_AUTH_CLONE_SUSPECTED');
      assert.strictEqual(cloneSwapRes.body.error?.legacyCode, 'CLONE_SUSPECTED');

      // 7b. Different installationId attempting to reuse genuine publicKeyHex -> 403 CLONE_SUSPECTED
      const newHwId = crypto.randomUUID();
      const newInstallId = `inst_${newHwId}`;
      const reusedKeySig = sign(genuine.privateKey, Buffer.from(`REGISTRATION:${newHwId}`, 'utf8'));
      const cloneReuseRes = await fetch(`${apiBase}/machines/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          installationId: newInstallId,
          publicKeyHex: genuine.publicKeyHex,
          descriptor: { hardwareId: newHwId, platform: 'win32' },
          selfSignature: reusedKeySig,
        }),
      });
      assert.strictEqual(cloneReuseRes.status, 403);
      const cloneReuseJson = await cloneReuseRes.json();
      assert.strictEqual(cloneReuseJson.error?.code, 'BE_AUTH_CLONE_SUSPECTED');
      assert.strictEqual(cloneReuseJson.error?.legacyCode, 'CLONE_SUSPECTED');
    });

    await t.test('8. Seat limit enforcement on register-bind & cross-account hijack protection', async () => {
      const user = await createAccountWithLimit('seat_cap_2', 2);
      const m1 = generateMachinePair('seat1');
      const m2 = generateMachinePair('seat2');
      const m3New = generateMachinePair('seat3-new');
      const m4Unbound = generateMachinePair('seat4-unbound');

      const reg1Init = await httpRegister(m1);
      assert.strictEqual(reg1Init.status, 200);
      const login1 = await httpLogin(user.email, user.password, m1);
      assert.strictEqual(login1.status, 200);

      assert.strictEqual((await httpRegister(m2)).status, 200);
      const login2 = await httpLogin(user.email, user.password, m2);
      assert.strictEqual(login2.status, 200);

      // Register m4 anonymously first (unbound)
      const reg4Anon = await httpRegister(m4Unbound);
      assert.strictEqual(reg4Anon.status, 200);

      // Authenticated registration of brand new m3 exceeds seat limit -> 403 SEAT_LIMIT_EXCEEDED
      const reg3Full = await httpRegister(m3New, login1.body.sessionId);
      assert.strictEqual(reg3Full.status, 403);
      assert.strictEqual(reg3Full.body.error?.code, 'SEAT_LIMIT_EXCEEDED');

      // Authenticated repeat registration of previously unbound m4 exceeds seat limit -> 403 SEAT_LIMIT_EXCEEDED
      const reg4BindFull = await httpRegister(m4Unbound, login1.body.sessionId);
      assert.strictEqual(reg4BindFull.status, 403);
      assert.strictEqual(reg4BindFull.body.error?.code, 'SEAT_LIMIT_EXCEEDED');

      // Authenticated repeat registration of already-bound m1 succeeds idempotently -> 200
      const reg1RepeatAuth = await httpRegister(m1, login1.body.sessionId);
      assert.strictEqual(reg1RepeatAuth.status, 200);
      assert.strictEqual(reg1RepeatAuth.body.machineId, reg1Init.body.machineId);

      // Cross-account hijack attempt against m1 must be rejected -> 403 MACHINE_ACCOUNT_MISMATCH
      const otherUser = await createAccountWithLimit('other_acc', 5);
      const otherSession = await pool.query(
        `INSERT INTO sessions (account_id, session_type, status, renew_after, expires_at)
         VALUES ($1, 'WEB', 'AUTHENTICATED', now() + interval '30 minutes', now() + interval '1 hour')
         RETURNING session_id`,
        [otherUser.accountId]
      );
      const hijackRes = await httpRegister(m1, otherSession.rows[0].session_id);
      assert.strictEqual(hijackRes.status, 403);
      assert.strictEqual(hijackRes.body.error?.code, 'MACHINE_ACCOUNT_MISMATCH');
    });

    await t.test('9-10. Concurrent repeat registration and service return-shape stability', async () => {
      const concurrentPair = generateMachinePair('concurrent-new');

      // Six simultaneous initial registrations for the exact same machine
      const initialBurst = await Promise.all(
        Array.from({ length: 6 }, () => httpRegister(concurrentPair))
      );
      for (const r of initialBurst) {
        assert.strictEqual(r.status, 200, `Expected 200 in concurrent initial burst, got ${r.status}: ${JSON.stringify(r.body)}`);
        assert.strictEqual(r.body.status, 'REGISTERED');
        assert.strictEqual(r.body.machineId, initialBurst[0].body.machineId);
      }

      // Six simultaneous repeat registrations for the already-existing machine
      const repeatBurst = await Promise.all(
        Array.from({ length: 6 }, () => httpRegister(concurrentPair))
      );
      for (const r of repeatBurst) {
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.status, 'REGISTERED');
        assert.strictEqual(r.body.machineId, initialBurst[0].body.machineId);
      }

      const dbRows = await pool.query(
        'SELECT machine_id FROM machines WHERE installation_id = $1',
        [concurrentPair.installationId]
      );
      assert.strictEqual(dbRows.rows.length, 1);

      // Direct domain service call returns consistent machine record
      const directMachine = await register(
        concurrentPair.installationId,
        concurrentPair.publicKeyHex,
        concurrentPair.descriptor,
        concurrentPair.selfSignature,
        null
      );
      assert.strictEqual(directMachine.machine_id, initialBurst[0].body.machineId);
      assert.strictEqual(directMachine.status, 'REGISTERED');
    });
  } finally {
    if (httpServer) {
      await new Promise((resolve) => httpServer.close(resolve));
    }
    if (poolMod) {
      try {
        await poolMod.closePool();
      } catch {}
    }
    if (dbCreated) {
      try {
        await adminClient.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
          [tempDbName]
        );
        await adminClient.query(`DROP DATABASE IF EXISTS "${tempDbName}"`);
      } catch {}
    }
    await adminClient.end();
    process.env = origEnv;
  }
});
