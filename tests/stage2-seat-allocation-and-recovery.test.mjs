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

test('Stage 2: Transactional Machine Seat Allocation, Non-Eviction, Cryptographic Continuity & Scoped Recovery', async (t) => {
  const baseUrl = process.env.DATABASE_URL;
  assert.ok(baseUrl, 'DATABASE_URL must be configured');

  const tempDbName = `handel_stage2_seats_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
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
    process.env.KMS_LOCAL_SECRET = `s2_kms_${crypto.randomBytes(24).toString('hex')}`;
    process.env.OTP_HMAC_SECRET = `s2_otp_${crypto.randomBytes(24).toString('hex')}`;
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
    const { authenticate } = await import('../src/app/authenticate.mjs');
    const { hashPassword } = await import('../src/crypto/hashing.mjs');

    const authRouter = (await import('../src/api/routes/auth.mjs')).default;
    const machinesRouter = (await import('../src/api/routes/machines.mjs')).default;
    const billingRouter = (await import('../src/api/routes/billing.mjs')).default;
    const meRouter = (await import('../src/api/routes/me.mjs')).default;
    const sessionsRouter = (await import('../src/api/routes/sessions.mjs')).default;
    const { errorHandler } = await import('../src/api/middleware/error-handler.mjs');

    const app = express();
    app.use(express.json());
    app.use('/api/v1/auth', authRouter);
    app.use('/api/v1/machines', machinesRouter);
    app.use('/api/v1/billing', billingRouter);
    app.use('/api/v1/me', meRouter);
    app.use('/api/v1/sessions', sessionsRouter);
    app.use(errorHandler);

    httpServer = http.createServer(app);
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const port = /** @type {import('net').AddressInfo} */ (httpServer.address()).port;
    const apiBase = `http://127.0.0.1:${port}/api/v1`;

    async function createAccountWithLimit(tag, maxMachines = 5) {
      const email = `${tag}_${Date.now()}_${crypto.randomBytes(2).toString('hex')}@handel-audit.test`;
      const password = 'SeatPolicyPass!2026';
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

    async function httpRegister(pair, sessionId = null) {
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

    await t.test('1-3. Five active machines bind cleanly; 6th rejects SEAT_LIMIT_EXCEEDED with zero active eviction; repeat register does not crash', async () => {
      const user = await createAccountWithLimit('five_seats', 5);
      const pairs = [];
      const logins = [];

      for (let i = 1; i <= 5; i += 1) {
        const pair = generateMachinePair(`m${i}`);
        const reg1 = await httpRegister(pair);
        assert.strictEqual(reg1.status, 200);
        // Repeat registration must return HTTP 200 without crashing on undefined evictedMachineIds
        const reg2 = await httpRegister(pair);
        assert.strictEqual(reg2.status, 200);
        assert.strictEqual(reg2.body.machineId, reg1.body.machineId);

        const log = await httpLogin(user.email, user.password, pair);
        assert.strictEqual(log.status, 200);
        assert.strictEqual(log.body.status, 'AUTHENTICATED');
        pairs.push(pair);
        logins.push(log.body);
      }

      // 6th active workstation must be rejected deterministically without evicting any of m1..m5
      const m6 = generateMachinePair('m6');
      const reg6 = await httpRegister(m6);
      assert.strictEqual(reg6.status, 200);
      const log6 = await httpLogin(user.email, user.password, m6);
      assert.strictEqual(log6.status, 403);
      assert.strictEqual(log6.body.error.code, 'SEAT_LIMIT_EXCEEDED');
      assert.ok(typeof log6.body.recoveryToken === 'string' && log6.body.recoveryToken.startsWith('sr_'));
      assert.strictEqual(log6.body.machines.length, 5);

      const dbMachines = (await pool.query(
        `SELECT machine_id, status FROM machines WHERE account_id = $1`,
        [user.accountId]
      )).rows;
      assert.strictEqual(dbMachines.length, 5);
      assert.ok(dbMachines.every((r) => r.status === 'REGISTERED'));

      const m6Row = (await pool.query(`SELECT account_id FROM machines WHERE machine_id = $1`, [reg6.body.machineId])).rows[0];
      assert.strictEqual(m6Row.account_id, null);

      // Existing 5 sessions still work cleanly
      const me1 = await fetch(`${apiBase}/me`, { headers: { Authorization: `Bearer ${logins[0].sessionId}` } });
      assert.strictEqual(me1.status, 200);
    });

    await t.test('4-5. Eligible dormant/logged-out machine is reclaimed according to threshold policy; insufficient dormant seats rejects cleanly', async () => {
      const user = await createAccountWithLimit('dormant', 2);
      const m1 = generateMachinePair('d1');
      const m2 = generateMachinePair('d2');
      await httpRegister(m1);
      await httpLogin(user.email, user.password, m1);
      await httpRegister(m2);
      await httpLogin(user.email, user.password, m2);

      // Age m1 beyond 1h threshold and expire its session/authorizations so ONLY m1 is dormant; keep m2 fresh & active
      await pool.query(
        `UPDATE sessions SET expires_at = now() - interval '2 hours', status = 'EXPIRED'
         WHERE machine_id = (SELECT machine_id FROM machines WHERE installation_id = $1)`,
        [m1.installationId]
      );
      await pool.query(
        `UPDATE authorizations SET status = 'EXPIRED', expires_at = now() - interval '2 hours'
         WHERE session_id IN (SELECT session_id FROM sessions WHERE machine_id = (SELECT machine_id FROM machines WHERE installation_id = $1))`,
        [m1.installationId]
      );
      await pool.query(
        `UPDATE machines SET last_verified_at = now() - interval '2 hours', updated_at = now() - interval '2 hours'
         WHERE installation_id = $1`,
        [m1.installationId]
      );

      // m3 reclaims dormant m1 while preserving active m2
      const m3 = generateMachinePair('d3');
      await httpRegister(m3);
      const log3 = await httpLogin(user.email, user.password, m3);
      assert.strictEqual(log3.status, 200);

      const m1Status = (await pool.query('SELECT status FROM machines WHERE installation_id = $1', [m1.installationId])).rows[0].status;
      const m2Status = (await pool.query('SELECT status FROM machines WHERE installation_id = $1', [m2.installationId])).rows[0].status;
      assert.strictEqual(m1Status, 'REVOKED');
      assert.strictEqual(m2Status, 'REGISTERED');

      // Now m2 and m3 are both active within 1h -> m4 is rejected SEAT_LIMIT_EXCEEDED without reclaiming active seats
      const m4 = generateMachinePair('d4');
      await httpRegister(m4);
      const log4 = await httpLogin(user.email, user.password, m4);
      assert.strictEqual(log4.status, 403);
      assert.strictEqual(log4.body.error.code, 'SEAT_LIMIT_EXCEEDED');
    });

    await t.test('6. Concurrent machine registrations/logins cannot exceed max_machines under SERIALIZABLE locking', async () => {
      const user = await createAccountWithLimit('conc', 2);
      const pairs = Array.from({ length: 5 }, (_, idx) => generateMachinePair(`conc_${idx}`));
      await Promise.all(pairs.map((p) => httpRegister(p)));

      const outcomes = await Promise.all(pairs.map((p) => httpLogin(user.email, user.password, p)));
      const okCount = outcomes.filter((o) => o.status === 200).length;
      const rejectedCount = outcomes.filter((o) => o.status === 403 && o.body?.error?.code === 'SEAT_LIMIT_EXCEEDED').length;

      assert.strictEqual(okCount, 2, 'Exactly max_machines (2) may succeed concurrently');
      assert.strictEqual(rejectedCount, 3, 'Remaining 3 concurrent sign-ins must be rejected with SEAT_LIMIT_EXCEEDED');

      const activeDb = (await pool.query(
        `SELECT count(*)::int AS cnt FROM machines WHERE account_id = $1 AND status != 'REVOKED'`,
        [user.accountId]
      )).rows[0].cnt;
      assert.strictEqual(activeDb, 2);
    });

    await t.test('7-9 + Scoped Recovery: Inactive machine recovers cryptographically, clone rejected, deactivated blocked without reactivation, recovery token tightly scoped & non-replayable', async () => {
      const user = await createAccountWithLimit('recover', 2);
      const m1 = generateMachinePair('rec1');
      const m2 = generateMachinePair('rec2');
      const m3 = generateMachinePair('rec3');

      const reg1 = await httpRegister(m1);
      const log1 = await httpLogin(user.email, user.password, m1);
      assert.strictEqual(log1.status, 200);
      await httpRegister(m2);
      await httpLogin(user.email, user.password, m2);

      // 6th (3rd on limit=2) triggers SEAT_LIMIT_EXCEEDED with scoped recovery token
      const reg3 = await httpRegister(m3);
      const conflict3 = await httpLogin(user.email, user.password, m3);
      assert.strictEqual(conflict3.status, 403);
      assert.strictEqual(conflict3.body.error.code, 'SEAT_LIMIT_EXCEEDED');
      const recToken = conflict3.body.recoveryToken;
      assert.ok(recToken);

      // Recovery token CANNOT access /me, /billing, /machines, DELETE /machines/:id, or /sessions/renew
      for (const [method, urlPath] of [
        ['GET', '/me'],
        ['GET', '/billing'],
        ['GET', '/machines'],
        ['DELETE', `/machines/${reg1.body.machineId}`],
      ]) {
        const res = await fetch(`${apiBase}${urlPath}`, {
          method,
          headers: { Authorization: `Bearer ${recToken}` },
        });
        assert.strictEqual(res.status, 401, `Recovery token must NOT grant general auth on ${method} ${urlPath}`);
      }

      // Recovery token CAN list sanitized devices
      const recList = await fetch(`${apiBase}/machines/seat-recovery`, {
        headers: { 'X-Seat-Recovery-Token': recToken },
      });
      assert.strictEqual(recList.status, 200);
      const recListBody = await recList.json();
      assert.strictEqual(recListBody.machines.length, 2);
      assert.strictEqual(recListBody.machines[0].public_key_hex, undefined);

      // Recovery token blocks self-deactivation (m3 is requesting_machine_id = reg3.body.machineId)
      const selfBlock = await fetch(`${apiBase}/machines/seat-recovery/deactivate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Seat-Recovery-Token': recToken },
        body: JSON.stringify({ machineId: reg3.body.machineId }),
      });
      assert.strictEqual(selfBlock.status, 403);
      assert.strictEqual((await selfBlock.json()).error.code, 'CURRENT_MACHINE_PROTECTED');

      // Recovery token blocks cross-account machine deactivation
      const otherUser = await createAccountWithLimit('other_acc', 2);
      const otherPair = generateMachinePair('other');
      const regOther = await httpRegister(otherPair);
      await httpLogin(otherUser.email, otherUser.password, otherPair);
      const crossAcct = await fetch(`${apiBase}/machines/seat-recovery/deactivate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Seat-Recovery-Token': recToken },
        body: JSON.stringify({ machineId: regOther.body.machineId }),
      });
      assert.strictEqual(crossAcct.status, 404);

      // Valid recovery deactivation revokes m1 and consumes token (single-use)
      const deact1 = await fetch(`${apiBase}/machines/seat-recovery/deactivate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Seat-Recovery-Token': recToken },
        body: JSON.stringify({ machineId: reg1.body.machineId }),
      });
      assert.strictEqual(deact1.status, 200);

      // Replay of same recovery token MUST fail
      const replay = await fetch(`${apiBase}/machines/seat-recovery/deactivate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Seat-Recovery-Token': recToken },
        body: JSON.stringify({ machineId: reg1.body.machineId }),
      });
      assert.strictEqual(replay.status, 401);
      assert.strictEqual((await replay.json()).error.code, 'SEAT_RECOVERY_TOKEN_CONSUMED');

      // Test 9: Deactivated m1 CANNOT authenticate via old session, unauthenticated /machines/register, or /auth/init without Ed25519 proof
      const m1OldMe = await fetch(`${apiBase}/me`, { headers: { Authorization: `Bearer ${log1.body.sessionId}` } });
      assert.ok(m1OldMe.status === 401 || m1OldMe.status === 403);

      const m1AnonReg = await httpRegister(m1);
      assert.strictEqual(m1AnonReg.body.status, 'REVOKED', 'Anonymous /machines/register must NOT un-revoke m1');

      const m1NoProofRes = await fetch(`${apiBase}/auth/init`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: user.email,
          password: user.password,
          machineId: m1.installationId,
          protocolVersion: 2,
          clientNonce: 'no-proof',
        }),
      });
      assert.strictEqual(m1NoProofRes.status, 403);
      const noProofBody = await m1NoProofRes.json();
      assert.strictEqual(noProofBody.error.code, 'BE_AUTH_MACHINE_REVOKED');
      assert.strictEqual(noProofBody.error.legacyCode, 'MACHINE_REVOKED');

      // m3 retries sign-in and succeeds cleanly now that m1 freed a seat
      const m3Retry = await httpLogin(user.email, user.password, m3);
      assert.strictEqual(m3Retry.status, 200);
      assert.strictEqual(m3Retry.body.status, 'AUTHENTICATED');

      // Test 8: Clone attempt against m1 (same installationId, different Ed25519 keypair) rejected both on register & auth/init
      const clonedBase = generateMachinePair('clone_m1');
      const clonedM1 = {
        ...clonedBase,
        rawHardwareId: m1.rawHardwareId,
        installationId: m1.installationId,
        descriptor: { ...clonedBase.descriptor, hardwareId: m1.rawHardwareId },
      };
      clonedM1.selfSignature = sign(clonedM1.privateKey, Buffer.from(`REGISTRATION:${clonedM1.rawHardwareId}`, 'utf8'));
      const cloneReg = await httpRegister(clonedM1);
      assert.strictEqual(cloneReg.status, 403);
      assert.strictEqual(cloneReg.body.error.code, 'BE_AUTH_CLONE_SUSPECTED');
      const cloneAuth = await httpLogin(user.email, user.password, clonedM1);
      assert.strictEqual(cloneAuth.status, 403);
      assert.strictEqual(cloneAuth.body.error.code, 'BE_AUTH_CLONE_SUSPECTED');

      // Test 7: Free m2 via authenticated DELETE so seat is open, then legitimate m1 recovers with Ed25519 proof!
      const m2Row = (await pool.query('SELECT machine_id FROM machines WHERE installation_id = $1', [m2.installationId])).rows[0];
      const delM2 = await fetch(`${apiBase}/machines/${m2Row.machine_id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${m3Retry.body.sessionId}` },
      });
      assert.strictEqual(delM2.status, 200);

      const m1Recover = await httpLogin(user.email, user.password, m1);
      assert.strictEqual(m1Recover.status, 200);
      assert.strictEqual(m1Recover.body.status, 'AUTHENTICATED');
      const m1RowPost = (await pool.query('SELECT status, machine_generation FROM machines WHERE installation_id = $1', [m1.installationId])).rows[0];
      assert.strictEqual(m1RowPost.status, 'REGISTERED');
      assert.ok(Number(m1RowPost.machine_generation) >= 2);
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
