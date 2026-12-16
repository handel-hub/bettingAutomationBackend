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

test('Stage 9 Backend: Desktop Release Catalog, AuthZ, Validation & Empty-Catalog Safety', async (t) => {
  const baseUrl = process.env.DATABASE_URL;
  assert.ok(baseUrl, 'DATABASE_URL must be configured');

  const tempDbName = `handel_stage9_rel_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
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
    process.env.KMS_PROVIDER = 'local';
    process.env.KMS_LOCAL_SECRET = `s9_rel_${crypto.randomBytes(24).toString('hex')}`;
    process.env.OTP_HMAC_SECRET = `s9_otp_${crypto.randomBytes(24).toString('hex')}`;
    process.env.PAYMENT_PROVIDER = 'stub';
    process.env.ALLOW_TEST_PAYMENT_STUB = 'true';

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

    const { createAdminUser, adminLogin } = await import('../src/admin/service.mjs');
    const updatesRouter = (await import('../src/api/routes/updates.mjs')).default;
    const { errorHandler } = await import('../src/api/middleware/error-handler.mjs');

    const app = express();
    app.use(express.json());
    app.use('/api/v1/updates', updatesRouter);
    app.use(errorHandler);

    httpServer = http.createServer(app);
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const port = /** @type {import('net').AddressInfo} */ (httpServer.address()).port;
    const apiBase = `http://127.0.0.1:${port}/api/v1`;

    // Provision operator user + active session
    const opRes = await pool.query(
      `INSERT INTO accounts (email, credentials_hash, status, email_verified_at)
       VALUES ('rel-op@handel.test', 'hash', 'ACTIVE', now()) RETURNING account_id`
    );
    const accountId = opRes.rows[0].account_id;
    const sessRes = await pool.query(
      `INSERT INTO sessions (account_id, session_type, status, renew_after, expires_at)
       VALUES ($1, 'WEB', 'AUTHENTICATED', now() + interval '30 minutes', now() + interval '2 hours')
       RETURNING session_id`,
      [accountId]
    );
    const operatorToken = sessRes.rows[0].session_id;

    // Provision SUPER_ADMIN and SUPPORT admin users
    const superAdminEmail = `super-${Date.now()}@handel.test`;
    const supportAdminEmail = `support-${Date.now()}@handel.test`;
    await createAdminUser(superAdminEmail, 'SuperPass123!', 'SUPER_ADMIN');
    await createAdminUser(supportAdminEmail, 'SupportPass123!', 'SUPPORT');
    const superLogin = await adminLogin(superAdminEmail, 'SuperPass123!', '000000');
    const supportLogin = await adminLogin(supportAdminEmail, 'SupportPass123!', '000000');

    await t.test('1. Empty catalog returns safe no_update feed and 404 YAML (ignores unverified legacy rows); unauthenticated fails 401', async () => {
      const unauth = await fetch(`${apiBase}/updates/latest`);
      assert.strictEqual(unauth.status, 401);

      const emptyJson = await fetch(`${apiBase}/updates/latest?channel=stable&platform=win32&arch=x64`, {
        headers: { Authorization: `Bearer ${operatorToken}` },
      });
      assert.strictEqual(emptyJson.status, 200);
      const body = await emptyJson.json();
      assert.strictEqual(body.status, 'no_update');
      assert.strictEqual(body.available, false);
      assert.strictEqual(body.release, null);

      const emptyYml = await fetch(`${apiBase}/updates/stable/latest.yml`, {
        headers: { Authorization: `Bearer ${operatorToken}` },
      });
      assert.strictEqual(emptyYml.status, 404);
    });

    await t.test('2. Unsupported platform/architecture returns 400 UNSUPPORTED_PLATFORM', async () => {
      const badPlatform = await fetch(`${apiBase}/updates/latest?platform=plan9&arch=x64`, {
        headers: { Authorization: `Bearer ${operatorToken}` },
      });
      assert.strictEqual(badPlatform.status, 400);
      const pBody = await badPlatform.json();
      assert.strictEqual(pBody.error?.code, 'UNSUPPORTED_PLATFORM');

      const badArch = await fetch(`${apiBase}/updates/latest?platform=win32&arch=mips64`, {
        headers: { Authorization: `Bearer ${operatorToken}` },
      });
      assert.strictEqual(badArch.status, 400);
      const aBody = await badArch.json();
      assert.strictEqual(aBody.error?.code, 'UNSUPPORTED_PLATFORM');
    });

    await t.test('3. Unauthorized release registration is rejected (401/403)', async () => {
      const samplePayload = {
        version: '1.2.0',
        channel: 'stable',
        platform: 'win32',
        arch: 'x64',
        sha256: 'a'.repeat(64),
        sha512: 'base64sha512valueplaceholder==',
        sizeBytes: 102400,
        artifactUrl: 'https://releases.example.com/HANDEL-Setup-1.2.0.exe',
      };

      const noAuth = await fetch(`${apiBase}/updates/admin/releases`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(samplePayload),
      });
      assert.strictEqual(noAuth.status, 401);

      const opAttempt = await fetch(`${apiBase}/updates/admin/releases`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${operatorToken}` },
        body: JSON.stringify(samplePayload),
      });
      assert.strictEqual(opAttempt.status, 401);

      const supportAttempt = await fetch(`${apiBase}/updates/admin/releases`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${supportLogin.sessionId}` },
        body: JSON.stringify(samplePayload),
      });
      assert.strictEqual(supportAttempt.status, 403);
    });

    await t.test('4. Invalid release metadata is rejected cleanly with 400 VALIDATION_ERROR', async () => {
      const invalidCases = [
        { version: 'bad-ver', sha256: 'a'.repeat(64), sha512: 'abcd'.repeat(8), sizeBytes: 1000, artifactUrl: 'https://r.example.com/a.exe' },
        { version: '1.2.0', sha256: 'short', sha512: 'abcd'.repeat(8), sizeBytes: 1000, artifactUrl: 'https://r.example.com/a.exe' },
        { version: '1.2.0', sha256: 'a'.repeat(64), sha512: 'abcd'.repeat(8), sizeBytes: -5, artifactUrl: 'https://r.example.com/a.exe' },
        { version: '1.2.0', sha256: 'a'.repeat(64), sha512: 'abcd'.repeat(8), sizeBytes: 1000, artifactUrl: 'http://insecure.example.com/a.exe' },
        { version: '1.2.0', platform: 'solaris', sha256: 'a'.repeat(64), sha512: 'abcd'.repeat(8), sizeBytes: 1000, artifactUrl: 'https://r.example.com/a.exe' },
        { version: '1.2.0', sha256: 'a'.repeat(64), sha512: 'abcd'.repeat(8), sizeBytes: 1000 },
      ];

      for (const bad of invalidCases) {
        const res = await fetch(`${apiBase}/updates/admin/releases`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superLogin.sessionId}` },
          body: JSON.stringify(bad),
        });
        assert.strictEqual(res.status, 400, `Expected 400 for payload ${JSON.stringify(bad)}, got ${res.status}`);
      }
    });

    await t.test('5-6. Valid SUPER_ADMIN registration records audit event, signs manifest without exposing private key, and serves verified operator feed', async () => {
      const artifactBuf = Buffer.from('FAKE_DESKTOP_INSTALLER_PAYLOAD_FOR_HASHING');
      const sha256 = crypto.createHash('sha256').update(artifactBuf).digest('hex');
      const sha512 = crypto.createHash('sha512').update(artifactBuf).digest('base64');

      const regRes = await fetch(`${apiBase}/updates/admin/releases`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${superLogin.sessionId}`,
        },
        body: JSON.stringify({
          version: '1.3.0',
          channel: 'stable',
          platform: 'win32',
          arch: 'x64',
          sha256,
          sha512,
          sizeBytes: artifactBuf.length,
          artifactUrl: 'https://releases.handel.invalid/HANDEL-Setup-1.3.0.exe',
          minSupportedVersion: '1.0.0',
          releaseNotes: 'Stage 9 release catalog test',
        }),
      });
      assert.strictEqual(regRes.status, 201);
      const regBody = await regRes.json();
      assert.strictEqual(regBody.release.version_id, '1.3.0');
      assert.ok(regBody.release.signature, 'Server KMS must attach signature when omitted');
      assert.strictEqual(JSON.stringify(regBody).includes('PRIVATE KEY'), false);

      // Verify auditable event logged
      const auditRes = await pool.query(
        "SELECT reason, metadata FROM security_events WHERE reason = 'desktop_release_registered' ORDER BY created_at DESC LIMIT 1"
      );
      assert.strictEqual(auditRes.rows.length, 1);
      assert.strictEqual(auditRes.rows[0].metadata.version, '1.3.0');

      // Verify operator feed response matches desktop contract and exposes NO private key or objectKey
      const feedRes = await fetch(`${apiBase}/updates/latest?channel=stable&platform=win32&arch=x64`, {
        headers: { Authorization: `Bearer ${operatorToken}` },
      });
      assert.strictEqual(feedRes.status, 200);
      const feedBody = await feedRes.json();
      assert.strictEqual(feedBody.status, 'update_available');
      assert.strictEqual(feedBody.available, true);
      assert.strictEqual(feedBody.release.version, '1.3.0');
      assert.strictEqual(feedBody.release.platform, 'win32');
      assert.strictEqual(feedBody.release.arch, 'x64');
      assert.strictEqual(feedBody.release.artifactUrl, 'https://releases.handel.invalid/HANDEL-Setup-1.3.0.exe');
      assert.strictEqual(feedBody.release.sha256, sha256);
      assert.strictEqual(feedBody.release.sha512, sha512);
      assert.strictEqual(feedBody.release.sizeBytes, artifactBuf.length);
      assert.strictEqual(feedBody.release.signature, regBody.release.signature);
      assert.strictEqual(feedBody.release.objectKey, undefined);
      assert.strictEqual(JSON.stringify(feedBody).includes('PRIVATE KEY'), false);
    });
  } finally {
    if (httpServer) {
      await new Promise((resolve) => httpServer.close(resolve));
    }
    if (poolMod) {
      try { await poolMod.closePool(); } catch {}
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
