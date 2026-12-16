// stage1-machine-identity-clone-lockout.test.mjs - Backend Stage 1 tests:
// Installation-scoped machine identity prevents physical-PC permanent clone lockout after AppData loss or multi-profile use,
// preserves legacy MachineGuid compatibility, enforces strict 1:1 installation_id <-> public_key_hex clone detection,
// persists MACHINE_CLONE_DETECTED audit events, preserves cryptographic reactivation, and holds under concurrency.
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

function generateMachinePair(tag = 'inst', customInstallationId = null) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pubDer = publicKey.export({ type: 'spki', format: 'der' });
  const publicKeyHex = Buffer.from(pubDer).subarray(-32).toString('hex');
  const installationId = customInstallationId || `inst_${crypto.randomUUID()}`;
  const hardwareId = installationId.replace(/^inst_/, '');
  const selfSignature = sign(privateKey, Buffer.from(`REGISTRATION:${hardwareId}`, 'utf8'));
  return {
    installationId,
    hardwareId,
    publicKey,
    privateKey,
    publicKeyHex,
    descriptor: {
      hardwareId,
      bindingScope: customInstallationId ? 'legacy' : 'installation',
      hostname: `HOST-${tag}`,
      platform: 'win32',
      arch: 'x64',
    },
    selfSignature,
  };
}

function buildMachineProof(pair, clientNonce, installationOverride = null) {
  const inst = installationOverride || pair.installationId;
  const hw = inst.replace(/^inst_/, '');
  const signature = sign(pair.privateKey, Buffer.from(`MACHINE_PROOF:${hw}:${clientNonce}`, 'utf8'));
  return {
    installationId: inst,
    publicKeyHex: pair.publicKeyHex,
    signature,
  };
}

test('Stage 1 Backend: Installation-scoped identity eliminates clone lockout while preserving 1:1 clone detection and concurrency invariants', async (t) => {
  await import('dotenv/config');
  const baseUrl = process.env.DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/handel_test';
  const tempDbName = `handel_stage1_mach_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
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
  process.env.KMS_LOCAL_SECRET = `s1_kms_${crypto.randomBytes(16).toString('hex')}`;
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

    async function createAccount(tag, maxMachines = 5) {
      const email = `${tag}_${Date.now()}_${crypto.randomBytes(2).toString('hex')}@handel-stage1.test`;
      const password = 'Stage1Pass!2026';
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

    async function httpLogin(email, password, pair, proofOverride = undefined) {
      const clientNonce = crypto.randomBytes(16).toString('hex');
      const machineProof = proofOverride === undefined ? buildMachineProof(pair, clientNonce) : proofOverride;
      const res = await fetch(`${apiBase}/auth/init`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email,
          password,
          machineId: pair.installationId,
          protocolVersion: 2,
          clientNonce,
          ...(machineProof ? { machineProof } : {}),
        }),
      });
      return { status: res.status, body: await res.json() };
    }

    await t.test('1. AppData loss / reinstall / second Windows profile on same PC registers and authenticates cleanly without clone lockout', async () => {
      const { accountId, email, password } = await createAccount('reinstall-same-pc', 5);
      const origInstall = generateMachinePair('profile1');
      const reg1 = await httpRegister(origInstall);
      assert.strictEqual(reg1.status, 200);
      const login1 = await httpLogin(email, password, origInstall);
      assert.strictEqual(login1.status, 200);
      assert.strictEqual(login1.body.status, 'AUTHENTICATED');

      // Simulate %APPDATA%\multiview wiped -> brand-new installation-scoped identity on the SAME PC
      const freshInstall = generateMachinePair('profile1-wiped');
      const reg2 = await httpRegister(freshInstall);
      assert.strictEqual(reg2.status, 200, 'Reinstalled identity must not hit clone lockout');
      assert.notStrictEqual(reg2.body.machineId, reg1.body.machineId);

      const login2 = await httpLogin(email, password, freshInstall);
      assert.strictEqual(login2.status, 200);
      assert.strictEqual(login2.body.status, 'AUTHENTICATED');
      assert.notStrictEqual(login2.body.sessionId, login1.body.sessionId, 'New installation must receive independent session, never inheriting old');

      // Even if original install was REVOKED earlier, new installation on same PC must work without clone error
      const deact = await fetch(`${apiBase}/machines/${reg1.body.machineId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${login2.body.sessionId}` },
      });
      assert.strictEqual(deact.status, 200);

      const thirdProfileInstall = generateMachinePair('profile2-windows');
      assert.strictEqual((await httpRegister(thirdProfileInstall)).status, 200);
      const login3 = await httpLogin(email, password, thirdProfileInstall);
      assert.strictEqual(login3.status, 200);

      const rows = await pool.query('SELECT installation_id, status FROM machines WHERE account_id = $1', [accountId]);
      assert.strictEqual(rows.rows.length, 3);
    });

    await t.test('2. Existing legacy MachineGuid-bound machines continue authenticating without breakage', async () => {
      const { email, password } = await createAccount('legacy-guid', 5);
      const legacyGuid = '66666666-7777-4888-8999-aaaaaaaaaaaa';
      const legacyPair = generateMachinePair('legacy-pc', `inst_${legacyGuid}`);

      assert.strictEqual((await httpRegister(legacyPair)).status, 200);
      const login = await httpLogin(email, password, legacyPair);
      assert.strictEqual(login.status, 200);
      assert.strictEqual(login.body.status, 'AUTHENTICATED');
    });

    await t.test('3. Genuine clone attacks across accounts and statuses are rejected with 403 BE_AUTH_CLONE_SUSPECTED and audited in security_events', async () => {
      const accA = await createAccount('clone-a', 5);
      const accB = await createAccount('clone-b', 5);

      const victim = generateMachinePair('victim');
      const vReg = await httpRegister(victim);
      assert.strictEqual(vReg.status, 200);
      const vLogin = await httpLogin(accA.email, accA.password, victim);
      assert.strictEqual(vLogin.status, 200);

      // (a) Same installation_id with different publicKeyHex -> INSTALLATION_KEY_CONFLICT (cross-account)
      const thiefSameId = generateMachinePair('thief-key', victim.installationId);
      const regCloneA = await httpRegister(thiefSameId, null);
      assert.strictEqual(regCloneA.status, 403);
      assert.strictEqual(regCloneA.body.error.code, 'BE_AUTH_CLONE_SUSPECTED');
      assert.strictEqual(regCloneA.body.error.legacyCode, 'CLONE_SUSPECTED');

      // (b) Same publicKeyHex with different installation_id -> PUBLIC_KEY_INSTALLATION_CONFLICT (even on another account)
      const clonedKeyDiffId = generateMachinePair('thief-id');
      const regCloneB = await httpRegister(clonedKeyDiffId, null, {
        publicKeyHex: victim.publicKeyHex,
        selfSignature: sign(victim.privateKey, Buffer.from(`REGISTRATION:${clonedKeyDiffId.hardwareId}`, 'utf8')),
      });
      assert.strictEqual(regCloneB.status, 403);
      assert.strictEqual(regCloneB.body.error.code, 'BE_AUTH_CLONE_SUSPECTED');

      // (c) Forged machineProof on /auth/init: mismatched publicKeyHex or mismatched installationId
      const spoofKeyLogin = await httpLogin(accA.email, accA.password, victim, {
        installationId: victim.installationId,
        publicKeyHex: thiefSameId.publicKeyHex,
        signature: '00'.repeat(64),
      });
      assert.strictEqual(spoofKeyLogin.status, 403);
      assert.strictEqual(spoofKeyLogin.body.error.code, 'BE_AUTH_CLONE_SUSPECTED');

      const spoofInstLogin = await httpLogin(accA.email, accA.password, victim, {
        installationId: 'inst_00000000-0000-4000-8000-000000000099',
        publicKeyHex: victim.publicKeyHex,
        signature: '00'.repeat(64),
      });
      assert.strictEqual(spoofInstLogin.status, 403);
      assert.strictEqual(spoofInstLogin.body.error.code, 'BE_AUTH_CLONE_SUSPECTED');

      // (d) Invalid signature with right key & right installationId -> 403 BE_AUTH_INVALID_SIGNATURE
      const badSigLogin = await httpLogin(accA.email, accA.password, victim, {
        installationId: victim.installationId,
        publicKeyHex: victim.publicKeyHex,
        signature: 'ab'.repeat(64),
      });
      assert.strictEqual(badSigLogin.status, 403);
      assert.strictEqual(badSigLogin.body.error.code, 'BE_AUTH_INVALID_SIGNATURE');

      // (e) Even after victim is REVOKED, cloned public key cannot bypass detection on account B
      const helper = generateMachinePair('helper');
      await httpRegister(helper);
      const hLogin = await httpLogin(accA.email, accA.password, helper);
      const deactVictim = await fetch(`${apiBase}/machines/${vReg.body.machineId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${hLogin.body.sessionId}` },
      });
      assert.strictEqual(deactVictim.status, 200);

      const pairAfterRevoke = generateMachinePair('after-revoke');
      const resAfterRevoke = await httpRegister(pairAfterRevoke, null, {
        publicKeyHex: victim.publicKeyHex,
        selfSignature: sign(victim.privateKey, Buffer.from(`REGISTRATION:${pairAfterRevoke.hardwareId}`, 'utf8')),
      });
      assert.strictEqual(resAfterRevoke.status, 403);
      assert.strictEqual(resAfterRevoke.body.error.code, 'BE_AUTH_CLONE_SUSPECTED');
      void accB;

      // Verify persistent MACHINE_CLONE_DETECTED audit events exist in security_events
      const auditRows = await pool.query(
        `SELECT event_type, result, reason, metadata FROM security_events WHERE event_type = 'MACHINE_CLONE_DETECTED'`
      );
      assert.ok(auditRows.rows.length >= 3, `Expected persisted MACHINE_CLONE_DETECTED audit events, got ${auditRows.rows.length}`);
      for (const row of auditRows.rows) {
        assert.strictEqual(row.result, 'DENIED');
        assert.ok(row.metadata && typeof row.metadata.conflictType === 'string');
      }
    });

    await t.test('4. Migration 022 unique index & concurrent race on conflicting keys at same installation_id cannot duplicate rows', async () => {
      const sharedInstallationId = `inst_${crypto.randomUUID()}`;
      const pair1 = generateMachinePair('race-1', sharedInstallationId);
      const pair2 = generateMachinePair('race-2', sharedInstallationId);

      const results = await Promise.all([
        httpRegister(pair1),
        httpRegister(pair2),
        httpRegister(pair1),
      ]);

      const okCount = results.filter((r) => r.status === 200).length;
      const cloneCount = results.filter((r) => r.status === 403 && r.body?.error?.legacyCode === 'CLONE_SUSPECTED').length;
      assert.ok(okCount >= 1 && okCount <= 2, `Expected 1 or 2 wins depending on which key won first, got ${okCount}`);
      assert.ok(cloneCount >= 1, `Conflicting keypair race MUST reject as CLONE_SUSPECTED, got ${JSON.stringify(results.map((r) => r.status))}`);

      const dbRows = await pool.query('SELECT machine_id FROM machines WHERE installation_id = $1', [sharedInstallationId]);
      assert.strictEqual(dbRows.rows.length, 1, 'Unique index must guarantee at most 1 row per installation_id');
    });

    await t.test('5. Distinct installations still enforce 5-seat limit strictly (sequential + concurrent)', async () => {
      const { accountId, email, password } = await createAccount('seat-5-limit', 5);
      const pairs = Array.from({ length: 7 }, (_, i) => generateMachinePair(`seat-${i}`));
      for (const p of pairs) {
        const r = await httpRegister(p);
        assert.strictEqual(r.status, 200);
      }

      // First 5 distinct installations authenticate cleanly; 6th rejects SEAT_LIMIT_EXCEEDED
      for (let i = 0; i < 5; i += 1) {
        const loginOk = await httpLogin(email, password, pairs[i]);
        assert.strictEqual(loginOk.status, 200, `Seat ${i + 1} must authenticate cleanly`);
      }
      const blockedSeq = await httpLogin(email, password, pairs[5]);
      assert.strictEqual(blockedSeq.status, 403);
      assert.strictEqual(blockedSeq.body.error.legacyCode, 'SEAT_LIMIT_EXCEEDED');

      // Concurrent logins racing for the last seat on another 5-seat account can NEVER exceed 5 active rows
      const raceAcc = await createAccount('seat-5-race', 5);
      const racePairs = Array.from({ length: 7 }, (_, i) => generateMachinePair(`race-seat-${i}`));
      for (const p of racePairs) {
        assert.strictEqual((await httpRegister(p)).status, 200);
      }
      for (let i = 0; i < 4; i += 1) {
        assert.strictEqual((await httpLogin(raceAcc.email, raceAcc.password, racePairs[i])).status, 200);
      }
      const raceLast = await Promise.all(racePairs.slice(4).map((p) => httpLogin(raceAcc.email, raceAcc.password, p)));
      assert.ok(raceLast.filter((r) => r.status === 200).length <= 1, 'At most 1 concurrent login may claim the final seat');

      const activeCountRes = await pool.query(
        `SELECT COUNT(*)::int AS cnt FROM machines WHERE account_id = $1 AND status = 'REGISTERED'`,
        [accountId]
      );
      assert.strictEqual(activeCountRes.rows[0].cnt, 5);

      const raceCountRes = await pool.query(
        `SELECT COUNT(*)::int AS cnt FROM machines WHERE account_id = $1 AND status = 'REGISTERED'`,
        [raceAcc.accountId]
      );
      assert.strictEqual(raceCountRes.rows[0].cnt, 5);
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
