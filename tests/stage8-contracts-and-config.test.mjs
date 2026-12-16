// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import pg from 'pg';

import { configSchema, isPlaceholderSecret } from '../src/config/schema.mjs';
import { getOtpHmacSecret, hashOtpCode } from '../src/domain/otp/service.mjs';
import { isOriginAllowed, parseAllowedOrigins } from '../src/utils/cors.mjs';
import {
  DEFAULT_MACHINE_SESSION_LIFETIME_MS,
  DEFAULT_WEB_SESSION_LIFETIME_MS,
  getMachineSessionPolicy,
  getWebSessionPolicy,
} from '../src/config/session-policy.mjs';
import { errorHandler } from '../src/api/middleware/error-handler.mjs';
import billingRouter from '../src/api/routes/billing.mjs';
import paymentsRouter from '../src/api/routes/payments.mjs';
import machinesRouter from '../src/api/routes/machines.mjs';
import adminRouter from '../src/admin/routes.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MIGRATIONS_DIR = path.resolve(__dirname, '../migrations');
dotenv.config({ path: path.resolve(__dirname, '../.env') });

const BASE_DB = 'postgres://user:pass@localhost:5432/db';
const VALID_KMS = 'a_very_secure_non_default_kms_secret_over_32_chars';
const VALID_OTP = 'b_very_secure_non_default_otp_hmac_secret_over_32_chars';
const BASE_PROD_ENV = {
  NODE_ENV: 'production',
  DATABASE_URL: BASE_DB,
  KMS_PROVIDER: 'local',
  KMS_LOCAL_SECRET: VALID_KMS,
  OTP_HMAC_SECRET: VALID_OTP,
  SITE_URL: 'https://console.handel.example',
  CORS_ALLOWED_ORIGINS: 'https://console.handel.example',
  PAYMENT_PROVIDER: 'paystack',
  PAYSTACK_SECRET_KEY: 'sk_live_real_secret_key_for_test',
};

function makeMockRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      res.statusCode = code;
      return res;
    },
    json(payload) {
      res.body = payload;
      return res;
    },
  };
  return res;
}

test('Stage 8 Config: Production rejects missing, placeholder, or weak OTP_HMAC_SECRET, SITE_URL, CORS, and test flags', () => {
  assert.strictEqual(configSchema.safeParse(BASE_PROD_ENV).success, true);

  // Missing OTP_HMAC_SECRET in production
  const missingOtp = configSchema.safeParse({ ...BASE_PROD_ENV, OTP_HMAC_SECRET: undefined });
  assert.strictEqual(missingOtp.success, false);

  // Placeholder OTP_HMAC_SECRET in production
  const placeholderOtp = configSchema.safeParse({
    ...BASE_PROD_ENV,
    OTP_HMAC_SECRET: 'default_dev_otp_hmac_secret_32_bytes_long',
  });
  assert.strictEqual(placeholderOtp.success, false);
  assert.strictEqual(isPlaceholderSecret('default_dev_otp_hmac_secret_32_bytes_long'), true);

  // Too short OTP_HMAC_SECRET in production
  const shortOtp = configSchema.safeParse({ ...BASE_PROD_ENV, OTP_HMAC_SECRET: 'short_secret' });
  assert.strictEqual(shortOtp.success, false);

  // getOtpHmacSecret rejects missing/placeholder in production without silent fallback
  assert.throws(
    () => getOtpHmacSecret({ NODE_ENV: 'production' }),
    /OTP_HMAC_SECRET/
  );
  assert.throws(
    () => getOtpHmacSecret({ NODE_ENV: 'production', OTP_HMAC_SECRET: 'changeme' }),
    /OTP_HMAC_SECRET/
  );
  assert.strictEqual(
    getOtpHmacSecret({ NODE_ENV: 'production', OTP_HMAC_SECRET: VALID_OTP }),
    VALID_OTP
  );

  // Missing / loopback / HTTP SITE_URL in production
  assert.strictEqual(configSchema.safeParse({ ...BASE_PROD_ENV, SITE_URL: undefined }).success, false);
  assert.strictEqual(configSchema.safeParse({ ...BASE_PROD_ENV, SITE_URL: 'http://console.handel.example' }).success, false);
  assert.strictEqual(configSchema.safeParse({ ...BASE_PROD_ENV, SITE_URL: 'https://localhost:3000' }).success, false);
  assert.strictEqual(configSchema.safeParse({ ...BASE_PROD_ENV, SITE_URL: 'javascript:alert(1)' }).success, false);

  // Missing / wildcard / HTTP / loopback CORS_ALLOWED_ORIGINS in production
  assert.strictEqual(configSchema.safeParse({ ...BASE_PROD_ENV, CORS_ALLOWED_ORIGINS: undefined }).success, false);
  assert.strictEqual(configSchema.safeParse({ ...BASE_PROD_ENV, CORS_ALLOWED_ORIGINS: '*' }).success, false);
  assert.strictEqual(configSchema.safeParse({ ...BASE_PROD_ENV, CORS_ALLOWED_ORIGINS: 'http://console.handel.example' }).success, false);
  assert.strictEqual(configSchema.safeParse({ ...BASE_PROD_ENV, CORS_ALLOWED_ORIGINS: 'https://127.0.0.1:3000' }).success, false);

  // Test provisioning / auto-seed disallowed in production
  assert.strictEqual(configSchema.safeParse({ ...BASE_PROD_ENV, AUTO_SEED_TEST_DATA: 'true' }).success, false);
  assert.strictEqual(configSchema.safeParse({ ...BASE_PROD_ENV, ALLOW_TEST_PROVISIONING: 'true' }).success, false);

  // Explicit dev/test config works cleanly without production secret requirements
  const devCfg = configSchema.safeParse({
    NODE_ENV: 'test',
    DATABASE_URL: BASE_DB,
    PAYMENT_PROVIDER: 'stub',
    ALLOW_TEST_PAYMENT_STUB: 'true',
  });
  assert.strictEqual(devCfg.success, true);
  assert.strictEqual(devCfg.data.SESSION_LIFETIME_MS, DEFAULT_WEB_SESSION_LIFETIME_MS);
  assert.strictEqual(devCfg.data.MACHINE_SESSION_LIFETIME_MS, DEFAULT_MACHINE_SESSION_LIFETIME_MS);
});

test('Stage 8 CORS: parses multiple normalized origins, rejects wildcard and legacy domains in production, supports OPTIONS preflight', async () => {
  const parsed = parseAllowedOrigins(' https://App.Handel.Example/ , https://console.handel.example/// ');
  assert.strictEqual(parsed.valid, true);
  assert.deepStrictEqual(parsed.origins, ['https://app.handel.example', 'https://console.handel.example']);

  assert.strictEqual(parseAllowedOrigins('*,https://app.handel.example').hasWildcard, true);

  const prevNodeEnv = process.env.NODE_ENV;
  const prevCors = process.env.CORS_ALLOWED_ORIGINS;
  try {
    process.env.NODE_ENV = 'production';
    delete process.env.CORS_ALLOWED_ORIGINS;
    assert.strictEqual(isOriginAllowed('https://console.bettingautomation.io'), false, 'Must not fall back to legacy domain');
    assert.strictEqual(isOriginAllowed('http://localhost:3000'), false, 'Must not allow localhost in production');

    process.env.CORS_ALLOWED_ORIGINS = 'https://app.handel.example/, https://admin.handel.example';
    assert.strictEqual(isOriginAllowed('https://app.handel.example'), true);
    assert.strictEqual(isOriginAllowed('https://admin.handel.example/'), true);
    assert.strictEqual(isOriginAllowed('https://evil.example'), false);

    // Wildcard must fail closed even if present in production env
    process.env.CORS_ALLOWED_ORIGINS = '*';
    assert.strictEqual(isOriginAllowed('https://app.handel.example'), false);
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
    if (prevCors === undefined) delete process.env.CORS_ALLOWED_ORIGINS;
    else process.env.CORS_ALLOWED_ORIGINS = prevCors;
  }

  // Express OPTIONS preflight verification
  const app = express();
  app.use(cors({
    origin: (origin, cb) => (isOriginAllowed(origin) ? cb(null, true) : cb(Object.assign(new Error('CORS_ORIGIN_DENIED'), { status: 403 }))),
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key', 'x-session-id', 'x-machine-id'],
  }));
  app.get('/ping', (_req, res) => res.send('pong'));
  app.use(errorHandler);

  const server = app.listen(0);
  const { port } = server.address();
  try {
    process.env.NODE_ENV = 'production';
    process.env.CORS_ALLOWED_ORIGINS = 'https://app.handel.example';

    const okPreflight = await fetch(`http://127.0.0.1:${port}/ping`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://app.handel.example',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'Authorization,Idempotency-Key',
      },
    });
    assert.strictEqual(okPreflight.status, 204);
    assert.strictEqual(okPreflight.headers.get('access-control-allow-origin'), 'https://app.handel.example');
    assert.strictEqual(okPreflight.headers.get('access-control-allow-credentials'), 'true');
    assert.ok(okPreflight.headers.get('access-control-allow-headers').includes('Idempotency-Key'));

    const deniedPreflight = await fetch(`http://127.0.0.1:${port}/ping`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://attacker.example', 'Access-Control-Request-Method': 'POST' },
    });
    assert.strictEqual(deniedPreflight.status, 403);
    const deniedJson = await deniedPreflight.json();
    assert.strictEqual(deniedJson.error.code, 'BE_AUTH_CORS_ORIGIN_DENIED');
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
    if (prevCors === undefined) delete process.env.CORS_ALLOWED_ORIGINS;
    else process.env.CORS_ALLOWED_ORIGINS = prevCors;
    await new Promise((r) => server.close(r));
  }
});

test('Stage 8 ErrorHandler: preserves domain statusCode/fields, maps SQLSTATE safely, and sanitizes internal 500 messages', async () => {
  // Domain error setting statusCode=403 (e.g. downloads service) must NOT become 500
  const domainErr = Object.assign(new Error('Active subscription required to download'), {
    statusCode: 403,
    code: 'SUBSCRIPTION_ENDED',
  });
  const resDomain = makeMockRes();
  await errorHandler(domainErr, { originalUrl: '/api/v1/downloads', method: 'POST', headers: {} }, resDomain, () => {});
  assert.strictEqual(resDomain.statusCode, 403);
  assert.strictEqual(resDomain.body.error.code, 'SUBSCRIPTION_ENDED');
  assert.strictEqual(resDomain.body.error.category, 'AUTHORIZATION');
  assert.strictEqual(resDomain.body.error.message, 'Active subscription required to download');

  // Validation error with fields preserved
  const valErr = Object.assign(new Error('Invalid email'), {
    status: 400,
    code: 'VALIDATION',
    fields: { email: 'Enter a valid email.' },
  });
  const resVal = makeMockRes();
  await errorHandler(valErr, { originalUrl: '/api/v1/me', method: 'PATCH', headers: {} }, resVal, () => {});
  assert.strictEqual(resVal.statusCode, 400);
  assert.deepStrictEqual(resVal.body.error.fields, { email: 'Enter a valid email.' });

  // Unhandled DB error (500) must NEVER leak raw SQL or internal error details to client
  const dbErr = new Error('SELECT password_hash FROM secret_table WHERE token="abc" failed');
  const res500 = makeMockRes();
  await errorHandler(dbErr, { originalUrl: '/api/v1/me', method: 'GET', headers: {} }, res500, () => {});
  assert.strictEqual(res500.statusCode, 500);
  assert.strictEqual(res500.body.error.code, 'BE_SYS_INTERNAL_ERROR');
  assert.strictEqual(res500.body.error.message, 'An internal server error occurred');
  assert.strictEqual(res500.body.error.message.includes('secret_table'), false);
  assert.strictEqual(res500.body.error.retryable, true);

  // SQLSTATE 22P02 -> 400 validation error without exposing DB details
  const badUuidErr = Object.assign(new Error('invalid input syntax for type uuid: "xyz"'), { code: '22P02' });
  const resUuid = makeMockRes();
  await errorHandler(badUuidErr, { originalUrl: '/api/v1/machines/xyz', method: 'DELETE', headers: {} }, resUuid, () => {});
  assert.strictEqual(resUuid.statusCode, 400);
  assert.strictEqual(resUuid.body.error.code, 'BE_VAL_SCHEMA_VIOLATION');
});

test('Stage 8 Route Envelopes: billing, payments, machines, and admin emit { error: { code, message } } cleanly', async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/billing', (req, _res, next) => { req.accountId = 'acc-1'; next(); }, billingRouter);
  app.use('/api/v1/payments', (req, _res, next) => { req.accountId = 'acc-1'; next(); }, paymentsRouter);
  app.use('/api/v1/machines', (req, _res, next) => { next(); }, machinesRouter);
  app.use('/api/v1/admin', adminRouter);
  app.use(errorHandler);

  const server = app.listen(0);
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}/api/v1`;

  try {
    const missRef = await fetch(`${base}/billing/checkout/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.strictEqual(missRef.status, 400);
    const missRefJson = await missRef.json();
    assert.strictEqual(missRefJson.error?.code, 'VALIDATION');

    const badReg = await fetch(`${base}/machines/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ installationId: 'i1' }),
    });
    assert.strictEqual(badReg.status, 400);
    const badRegJson = await badReg.json();
    assert.strictEqual(badRegJson.error?.code, 'VALIDATION');

    const badAdmin = await fetch(`${base}/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'a@b.c' }),
    });
    assert.strictEqual(badAdmin.status, 400);
    const badAdminJson = await badAdmin.json();
    assert.strictEqual(badAdminJson.error?.code, 'VALIDATION');

    const unauthAdmin = await fetch(`${base}/admin/overview`);
    assert.strictEqual(unauthAdmin.status, 401);
    const unauthAdminJson = await unauthAdmin.json();
    assert.strictEqual(unauthAdminJson.error?.code, 'ADMIN_AUTH_REQUIRED');

    const crossAccPay = await fetch(`${base}/payments/checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId: 'acc-2', planId: 'pro' }),
    });
    assert.strictEqual(crossAccPay.status, 403);
    const crossAccJson = await crossAccPay.json();
    assert.strictEqual(crossAccJson.error?.code, 'FORBIDDEN');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('Stage 8 Session Policy: WEB and MACHINE session lifetimes apply consistently to DB creation, authorization, and renewal', async () => {
  const baseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
  assert.ok(baseUrl, 'DATABASE_URL required for DB integration test');
  const parsed = new URL(baseUrl);
  assert.ok(parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');

  const adminUrl = new URL(baseUrl);
  adminUrl.pathname = '/postgres';
  const tempDbName = `handel_stage8_test_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const adminClient = new pg.Client({ connectionString: adminUrl.toString() });
  await adminClient.connect();

  let dbCreated = false;
  let poolMod = null;
  const origWebMs = process.env.SESSION_LIFETIME_MS;
  const origMachMs = process.env.MACHINE_SESSION_LIFETIME_MS;

  try {
    await adminClient.query(`CREATE DATABASE "${tempDbName}"`);
    dbCreated = true;

    const testUrl = new URL(baseUrl);
    testUrl.pathname = `/${tempDbName}`;
    process.env.NODE_ENV = 'test';
    process.env.ALLOW_TEST_PAYMENT_STUB = 'true';
    process.env.DATABASE_URL = testUrl.toString();
    process.env.SESSION_LIFETIME_MS = '1800000'; // 30 minutes
    process.env.MACHINE_SESSION_LIFETIME_MS = '600000'; // 10 minutes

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

    const { resetConfigCache } = await import('../src/config/index.mjs');
    resetConfigCache();
    poolMod = await import('../src/persistence/connection.mjs');
    const pool = poolMod.getPool();
    const { getKmsAdapter } = await import('../src/crypto/kms-adapter.mjs');
    await getKmsAdapter().initialize();
    const { hashPassword } = await import('../src/crypto/hashing.mjs');
    const { authenticate } = await import('../src/app/authenticate.mjs');
    const { renew } = await import('../src/domain/session/service.mjs');

    const pwHash = await hashPassword('Password123!');
    const accRes = await pool.query(
      `INSERT INTO accounts (email, credentials_hash, email_verified_at, status)
       VALUES ($1, $2, now(), 'ACTIVE') RETURNING account_id`,
      ['sessionpolicy@handel.test', pwHash]
    );
    const accountId = accRes.rows[0].account_id;

    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const spki = publicKey.export({ type: 'spki', format: 'der' });
    const pubHex = spki.subarray(-32).toString('hex');
    const machRes = await pool.query(
      `INSERT INTO machines (account_id, installation_id, public_key_hex, descriptor, status)
       VALUES ($1, 'inst_s8_1', $2, '{}', 'REGISTERED') RETURNING machine_id`,
      [accountId, pubHex]
    );
    const machineId = machRes.rows[0].machine_id;
    await pool.query(
      `INSERT INTO machine_session_states (account_id, machine_id, session_generation, authorization_revision, machine_generation)
       VALUES ($1, $2, 1, 1, 1)`,
      [accountId, machineId]
    );

    // Policy unit helper sanity
    assert.strictEqual(getWebSessionPolicy(1_000_000).lifetimeMs, 1_800_000);
    assert.strictEqual(getMachineSessionPolicy(1_000_000).lifetimeMs, 600_000);

    // 1. WEB session creation adheres strictly to SESSION_LIFETIME_MS (1800s)
    const webBefore = Date.now();
    const webAuth = await authenticate('sessionpolicy@handel.test', 'Password123!', null, 2, 'n1');
    assert.strictEqual(webAuth.sessionType, 'WEB');
    assert.strictEqual(webAuth.sessionLifetimeMs, 1_800_000);
    const webDb = (await pool.query('SELECT expires_at, renew_after FROM sessions WHERE session_id = $1', [webAuth.sessionId])).rows[0];
    const webDiffMs = new Date(webDb.expires_at).getTime() - webBefore;
    assert.ok(webDiffMs >= 1_790_000 && webDiffMs <= 1_820_000, `Expected ~1800s web TTL, got ${webDiffMs}`);
    assert.strictEqual(new Date(webDb.expires_at).toISOString(), webAuth.expiresAt);

    // 2. MACHINE session creation and authorization adhere strictly to MACHINE_SESSION_LIFETIME_MS (600s)
    const machBefore = Date.now();
    const machAuth = await authenticate('sessionpolicy@handel.test', 'Password123!', machineId, 2, 'n2');
    assert.strictEqual(machAuth.sessionType, 'MACHINE');
    assert.strictEqual(machAuth.sessionLifetimeMs, 600_000);
    const machDb = (await pool.query('SELECT expires_at, renew_after FROM sessions WHERE session_id = $1', [machAuth.sessionId])).rows[0];
    const authDb = (await pool.query('SELECT expires_at FROM authorizations WHERE session_id = $1', [machAuth.sessionId])).rows[0];
    const machDiffMs = new Date(machDb.expires_at).getTime() - machBefore;
    assert.ok(machDiffMs >= 590_000 && machDiffMs <= 620_000, `Expected ~600s machine TTL, got ${machDiffMs}`);
    assert.strictEqual(new Date(machDb.expires_at).toISOString(), machAuth.expiresAt);
    assert.strictEqual(new Date(authDb.expires_at).toISOString(), new Date(machDb.expires_at).toISOString());

    // 3. Machine renewal also applies MACHINE_SESSION_LIFETIME_MS (600s)
    const renewBefore = Date.now();
    const renewed = await renew(machAuth.sessionId, machineId, machAuth.sessionGeneration, 'n3');
    assert.strictEqual(renewed.sessionLifetimeMs, 600_000);
    const renewedDb = (await pool.query('SELECT expires_at FROM sessions WHERE session_id = $1', [machAuth.sessionId])).rows[0];
    const renewDiffMs = new Date(renewedDb.expires_at).getTime() - renewBefore;
    assert.ok(renewDiffMs >= 590_000 && renewDiffMs <= 620_000, `Expected ~600s renewed machine TTL, got ${renewDiffMs}`);
    assert.strictEqual(new Date(renewedDb.expires_at).toISOString(), renewed.expiresAt);
    assert.ok(typeof privateKey.type === 'string');
    assert.strictEqual(hashOtpCode('acc', 'VERIFY_EMAIL', '123456').length, 64);
  } finally {
    if (origWebMs === undefined) delete process.env.SESSION_LIFETIME_MS;
    else process.env.SESSION_LIFETIME_MS = origWebMs;
    if (origMachMs === undefined) delete process.env.MACHINE_SESSION_LIFETIME_MS;
    else process.env.MACHINE_SESSION_LIFETIME_MS = origMachMs;
    if (poolMod) await poolMod.closePool();
    if (dbCreated) {
      await adminClient.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [tempDbName]
      );
      await adminClient.query(`DROP DATABASE IF EXISTS "${tempDbName}"`);
    }
    await adminClient.end();
  }
});
