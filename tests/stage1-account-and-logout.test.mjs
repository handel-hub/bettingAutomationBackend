// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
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

function buildSignedEnvelope(serializeClientRequest, privateKey, { sessionId, machineId, clientGeneration = 1, payload = {} }) {
  const envelope = {
    version: 2,
    sessionId,
    machineId,
    nonce: crypto.randomBytes(16).toString('hex'),
    timestamp: Date.now(),
    clientGeneration,
    clientServerEpoch: 1,
    payload,
  };
  const messageBuffer = serializeClientRequest(envelope);
  const domainSeparated = Buffer.concat([Buffer.from('CONTROL_PLANE_V1', 'utf8'), messageBuffer]);
  const signature = crypto.sign(null, domainSeparated, privateKey).toString('hex');
  return { ...envelope, signature };
}

test('Stage 1: Account-Management Mutations & Authentication Session Revocation', async (t) => {
  const { baseUrl, adminUrl, configuredDbName } = getIsolatedAdminConnection();
  const tempDbName = `handel_stage1_test_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  if (tempDbName === configuredDbName) {
    throw new Error('ABORT: Test DB name collided with configured DB.');
  }

  const adminClient = new pg.Client({ connectionString: adminUrl });
  await adminClient.connect();

  let dbCreated = false;
  let poolMod = null;
  let server = null;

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

    const { resetConfigCache } = await import('../src/config/index.mjs');
    resetConfigCache();

    poolMod = await import('../src/persistence/connection.mjs');
    const pool = poolMod.getPool();
    const { hashPassword, verifyPassword } = await import('../src/crypto/hashing.mjs');
    const { serializeClientRequest } = await import('../src/protocol/canonical.mjs');
    const { getKmsAdapter } = await import('../src/crypto/kms-adapter.mjs');
    await getKmsAdapter().initialize();

    const meRouter = (await import('../src/api/routes/me.mjs')).default;
    const authRouter = (await import('../src/api/routes/auth.mjs')).default;
    const sessionsRouter = (await import('../src/api/routes/sessions.mjs')).default;
    const { errorHandler } = await import('../src/api/middleware/error-handler.mjs');

    const app = express();
    app.use(express.json());
    app.use('/api/v1/me', meRouter);
    app.use('/api/v1/auth', authRouter);
    app.use('/api/v1/sessions', sessionsRouter);
    app.use(errorHandler);

    server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    const addr = server.address();
    const apiBase = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}/api/v1`;

    // Seed two distinct verified accounts + sessions
    const initialPassword = 'OldPassword123!';
    const userAHash = await hashPassword(initialPassword);
    const userBHash = await hashPassword('UserBPassword123!');

    const userARes = await pool.query(
      `INSERT INTO accounts (email, credentials_hash, status, email_verified_at)
       VALUES ('user.a@handel.test', $1, 'ACTIVE', now())
       RETURNING account_id`,
      [userAHash]
    );
    const accountA = userARes.rows[0].account_id;
    await pool.query(
      `INSERT INTO operator_settings (account_id, name) VALUES ($1, 'User Alpha')`,
      [accountA]
    );

    const userBRes = await pool.query(
      `INSERT INTO accounts (email, credentials_hash, status, email_verified_at)
       VALUES ('user.b@handel.test', $1, 'ACTIVE', now())
       RETURNING account_id`,
      [userBHash]
    );
    const accountB = userBRes.rows[0].account_id;
    await pool.query(
      `INSERT INTO operator_settings (account_id, name) VALUES ($1, 'User Beta')`,
      [accountB]
    );

    const createWebSession = async (accountId) => {
      const res = await pool.query(
        `INSERT INTO sessions (account_id, machine_id, session_type, status, session_generation, renew_after, expires_at)
         VALUES ($1, NULL, 'WEB', 'AUTHENTICATED', 1, now() + interval '12 hours', now() + interval '24 hours')
         RETURNING session_id`,
        [accountId]
      );
      return res.rows[0].session_id;
    };

    const createMachineSession = async (accountId) => {
      const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
      const pubKeyHex = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
      const instId = crypto.randomUUID();
      const machRes = await pool.query(
        `INSERT INTO machines (installation_id, account_id, public_key_hex, descriptor, status)
         VALUES ($1, $2, $3, '{"platform":"win32"}'::jsonb, 'REGISTERED')
         RETURNING machine_id`,
        [instId, accountId, pubKeyHex]
      );
      const machineId = machRes.rows[0].machine_id;
      await pool.query(
        `INSERT INTO machine_session_states (account_id, machine_id, session_generation, authorization_revision, machine_generation)
         VALUES ($1, $2, 1, 1, 1)`,
        [accountId, machineId]
      );
      const sessRes = await pool.query(
        `INSERT INTO sessions (account_id, machine_id, session_type, status, session_generation, renew_after, expires_at)
         VALUES ($1, $2, 'DESKTOP', 'AUTHENTICATED', 1, now() + interval '1 hour', now() + interval '2 hours')
         RETURNING session_id`,
        [accountId, machineId]
      );
      const sessionId = sessRes.rows[0].session_id;
      await pool.query(
        `INSERT INTO authorizations (session_id, account_id, status, capability_set, observed_license_revision, expires_at)
         VALUES ($1, $2, 'VALID', '["CAP_TACTICAL_BET"]'::jsonb, 1, now() + interval '2 hours')`,
        [sessionId, accountId]
      );
      return { machineId, sessionId, privateKey };
    };

    const webSessA = await createWebSession(accountA);
    const webSessB = await createWebSession(accountB);

    await t.test('unauthenticated requests to /me routes and /auth/logout return 401', async () => {
      const checks = [
        fetch(`${apiBase}/me`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Hacker' }) }),
        fetch(`${apiBase}/me/password`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ currentPassword: 'a', newPassword: 'NewPassword123!' }) }),
        fetch(`${apiBase}/me`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'a' }) }),
        fetch(`${apiBase}/auth/logout`, { method: 'POST' }),
        fetch(`${apiBase}/auth/logout`, { method: 'POST', headers: { Authorization: 'Bearer not-a-uuid' } }),
        fetch(`${apiBase}/auth/logout`, { method: 'POST', headers: { Authorization: `Bearer ${crypto.randomUUID()}` } }),
      ];
      const responses = await Promise.all(checks);
      for (const r of responses) {
        assert.strictEqual(r.status, 401);
        const body = await r.json();
        assert.strictEqual(body.error?.code, 'UNAUTHORIZED');
      }
    });

    await t.test('PATCH /api/v1/me validates input and updates only permitted profile fields', async () => {
      const emptyRes = await fetch(`${apiBase}/me`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${webSessA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '   ' }),
      });
      assert.strictEqual(emptyRes.status, 400);
      assert.strictEqual((await emptyRes.json()).error?.code, 'VALIDATION');

      const longRes = await fetch(`${apiBase}/me`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${webSessA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'x'.repeat(256) }),
      });
      assert.strictEqual(longRes.status, 400);
      assert.strictEqual((await longRes.json()).error?.code, 'VALIDATION');

      const okRes = await fetch(`${apiBase}/me`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${webSessA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Adaeze Updated',
          avatarUrl: 'https://evil.example/avatar.png',
          email: 'hijack@handel.test',
        }),
      });
      assert.strictEqual(okRes.status, 200);
      const updated = await okRes.json();
      assert.deepStrictEqual(updated, {
        id: accountA,
        name: 'Adaeze Updated',
        email: 'user.a@handel.test',
        emailVerified: true,
      });

      const dbCheck = await pool.query(
        'SELECT name, avatar_url FROM operator_settings WHERE account_id = $1',
        [accountA]
      );
      assert.strictEqual(dbCheck.rows[0].name, 'Adaeze Updated');
      assert.strictEqual(dbCheck.rows[0].avatar_url, null);
    });

    await t.test('POST /api/v1/me/password enforces validation, step-up auth, and revokes other sessions', async () => {
      const otherMachine = await createMachineSession(accountA);

      // Missing current password
      const missingCur = await fetch(`${apiBase}/me/password`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${webSessA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ newPassword: 'NewPassword123!' }),
      });
      assert.strictEqual(missingCur.status, 400);
      assert.strictEqual((await missingCur.json()).error?.code, 'VALIDATION');

      // Weak/short new password
      const shortNew = await fetch(`${apiBase}/me/password`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${webSessA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: initialPassword, newPassword: 'short' }),
      });
      assert.strictEqual(shortNew.status, 400);
      assert.strictEqual((await shortNew.json()).error?.code, 'VALIDATION');

      // Wrong current password -> 403 FORBIDDEN
      const wrongCur = await fetch(`${apiBase}/me/password`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${webSessA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: 'WrongPassword!', newPassword: 'NewPassword123!' }),
      });
      assert.strictEqual(wrongCur.status, 403);
      assert.strictEqual((await wrongCur.json()).error?.code, 'FORBIDDEN');

      // Valid password change
      const newPassword = 'RotatedPassword123!';
      const changeRes = await fetch(`${apiBase}/me/password`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${webSessA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: initialPassword, newPassword }),
      });
      assert.strictEqual(changeRes.status, 200);
      assert.deepStrictEqual(await changeRes.json(), { updated: true });

      const accRow = (await pool.query('SELECT credentials_hash FROM accounts WHERE account_id = $1', [accountA])).rows[0];
      assert.strictEqual(await verifyPassword(newPassword, accRow.credentials_hash), true);
      assert.strictEqual(await verifyPassword(initialPassword, accRow.credentials_hash), false);

      // Current WEB session remains active; other machine session + authorization are revoked
      const curMe = await fetch(`${apiBase}/me`, { headers: { Authorization: `Bearer ${webSessA}` } });
      assert.strictEqual(curMe.status, 200);

      const otherMe = await fetch(`${apiBase}/me`, { headers: { Authorization: `Bearer ${otherMachine.sessionId}` } });
      assert.strictEqual(otherMe.status, 401);

      const authStatus = (
        await pool.query('SELECT status FROM authorizations WHERE session_id = $1', [otherMachine.sessionId])
      ).rows[0].status;
      assert.strictEqual(authStatus, 'REVOKED');
    });

    await t.test('POST /api/v1/auth/logout revokes WEB session, prevents cross-user revocation, and rejects reuse/repeats', async () => {
      // User A attempts to target User B's session via request body while authenticated as User A
      const logoutA = await fetch(`${apiBase}/auth/logout`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${webSessA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: webSessB }),
      });
      assert.strictEqual(logoutA.status, 200);
      assert.deepStrictEqual(await logoutA.json(), { loggedOut: true });

      // User A's session is LOGGED_OUT in PostgreSQL and no longer authenticates
      const sessARow = (await pool.query('SELECT status FROM sessions WHERE session_id = $1', [webSessA])).rows[0];
      assert.strictEqual(sessARow.status, 'LOGGED_OUT');

      const protectedAfter = await fetch(`${apiBase}/me`, { headers: { Authorization: `Bearer ${webSessA}` } });
      assert.strictEqual(protectedAfter.status, 401);

      // Repeated logout on logged-out session safely returns 401
      const repeatLogoutA = await fetch(`${apiBase}/auth/logout`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${webSessA}` },
      });
      assert.strictEqual(repeatLogoutA.status, 401);

      // User B's session was NOT touched and still works
      const sessBRow = (await pool.query('SELECT status FROM sessions WHERE session_id = $1', [webSessB])).rows[0];
      assert.strictEqual(sessBRow.status, 'AUTHENTICATED');
      const meB = await fetch(`${apiBase}/me`, { headers: { Authorization: `Bearer ${webSessB}` } });
      assert.strictEqual(meB.status, 200);
    });

    await t.test('Machine-bound session logout revokes session, authorizations, bumps generation, and blocks /sessions/renew', async () => {
      const m1 = await createMachineSession(accountA);
      const logoutBearerRes = await fetch(`${apiBase}/auth/logout`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${m1.sessionId}` },
      });
      assert.strictEqual(logoutBearerRes.status, 200);
      assert.deepStrictEqual(await logoutBearerRes.json(), { loggedOut: true });

      const s1Row = (await pool.query('SELECT status FROM sessions WHERE session_id = $1', [m1.sessionId])).rows[0];
      assert.strictEqual(s1Row.status, 'LOGGED_OUT');
      const a1Row = (await pool.query('SELECT status FROM authorizations WHERE session_id = $1', [m1.sessionId])).rows[0];
      assert.strictEqual(a1Row.status, 'REVOKED');
      const g1Row = (
        await pool.query('SELECT session_generation FROM machine_session_states WHERE machine_id = $1', [m1.machineId])
      ).rows[0];
      assert.strictEqual(Number(g1Row.session_generation), 2);

      // Signed ProtocolEnvelopeV2 logout also works via /api/v1/auth/logout and blocks subsequent /sessions/renew
      const m2 = await createMachineSession(accountA);
      const envLogout = buildSignedEnvelope(serializeClientRequest, m2.privateKey, {
        sessionId: m2.sessionId,
        machineId: m2.machineId,
        clientGeneration: 1,
        payload: {},
      });
      const envRes = await fetch(`${apiBase}/auth/logout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(envLogout),
      });
      assert.strictEqual(envRes.status, 200);
      assert.deepStrictEqual(await envRes.json(), { loggedOut: true });

      const envRenew = buildSignedEnvelope(serializeClientRequest, m2.privateKey, {
        sessionId: m2.sessionId,
        machineId: m2.machineId,
        clientGeneration: 2,
        payload: {},
      });
      const renewAfter = await fetch(`${apiBase}/sessions/renew`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(envRenew),
      });
      assert.strictEqual(renewAfter.status, 401);
    });

    await t.test('DELETE /api/v1/me validates step-up password, enforces active-subscription conflict, and schedules deletion', async () => {
      const freshSessA = await createWebSession(accountA);

      // Missing password -> 400 VALIDATION
      const missingPass = await fetch(`${apiBase}/me`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${freshSessA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.strictEqual(missingPass.status, 400);
      assert.strictEqual((await missingPass.json()).error?.code, 'VALIDATION');

      // Wrong password -> 403 FORBIDDEN
      const wrongPass = await fetch(`${apiBase}/me`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${freshSessA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'IncorrectPassword!' }),
      });
      assert.strictEqual(wrongPass.status, 403);
      assert.strictEqual((await wrongPass.json()).error?.code, 'FORBIDDEN');

      // Active subscription blocks deletion with 409 CONFLICT
      await pool.query(
        `INSERT INTO plan_entitlements (plan_id, capabilities, limits)
         VALUES ('pro', '["CAP_TACTICAL_BET"]'::jsonb, '{}'::jsonb)
         ON CONFLICT (plan_id) DO NOTHING`
      );
      await pool.query(
        `INSERT INTO subscriptions (account_id, provider_subscription_id, plan_id, status, current_period_start, current_period_end)
         VALUES ($1, $2, 'pro', 'ACTIVE', now(), now() + interval '30 days')`,
        [accountA, `sub_test_${Date.now()}`]
      );
      const conflictRes = await fetch(`${apiBase}/me`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${freshSessA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'RotatedPassword123!' }),
      });
      assert.strictEqual(conflictRes.status, 409);
      assert.strictEqual((await conflictRes.json()).error?.code, 'CONFLICT');

      // Cancel subscription in DB then delete account -> 200 & session revoked
      await pool.query(`UPDATE subscriptions SET status = 'CANCELLED' WHERE account_id = $1`, [accountA]);
      const delRes = await fetch(`${apiBase}/me`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${freshSessA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'RotatedPassword123!' }),
      });
      assert.strictEqual(delRes.status, 200);
      const delBody = await delRes.json();
      assert.strictEqual(delBody.deleted, true);
      assert.ok(delBody.deletionScheduledAt);

      const settingsRow = (
        await pool.query('SELECT account_status, deletion_scheduled_at FROM operator_settings WHERE account_id = $1', [accountA])
      ).rows[0];
      assert.strictEqual(settingsRow.account_status, 'PENDING_DELETION');
      assert.ok(settingsRow.deletion_scheduled_at);

      const postDeleteMe = await fetch(`${apiBase}/me`, { headers: { Authorization: `Bearer ${freshSessA}` } });
      assert.strictEqual(postDeleteMe.status, 401);
    });

    await t.test('Database / domain failures propagate errors instead of reporting false success', async () => {
      const liveSessB = await createWebSession(accountB);
      const origClientQuery = pg.Client.prototype.query;

      // 1. Simulate DB failure inside logout transaction
      pg.Client.prototype.query = function (...args) {
        const queryArg = args[0];
        const sql = typeof queryArg === 'string' ? queryArg : (queryArg?.text || '');
        if (typeof sql === 'string' && sql.includes("SET status = 'LOGGED_OUT'")) {
          const lastArg = args[args.length - 1];
          const err = new Error('simulated_db_logout_failure');
          if (typeof lastArg === 'function') {
            lastArg(err);
            return undefined;
          }
          return Promise.reject(err);
        }
        return origClientQuery.apply(this, args);
      };

      try {
        const failLogoutRes = await fetch(`${apiBase}/auth/logout`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${liveSessB}` },
        });
        assert.strictEqual(failLogoutRes.status, 500);
      } finally {
        pg.Client.prototype.query = origClientQuery;
      }

      const sessCheck = (await pool.query('SELECT status FROM sessions WHERE session_id = $1', [liveSessB])).rows[0];
      assert.strictEqual(sessCheck.status, 'AUTHENTICATED');

      // 2. Simulate DB failure in settings domain service on PATCH /api/v1/me
      pg.Client.prototype.query = function (...args) {
        const queryArg = args[0];
        const sql = typeof queryArg === 'string' ? queryArg : (queryArg?.text || '');
        if (typeof sql === 'string' && sql.includes('UPDATE operator_settings')) {
          const lastArg = args[args.length - 1];
          const err = new Error('simulated_db_settings_failure');
          if (typeof lastArg === 'function') {
            lastArg(err);
            return undefined;
          }
          return Promise.reject(err);
        }
        return origClientQuery.apply(this, args);
      };

      try {
        const failMeRes = await fetch(`${apiBase}/me`, {
          method: 'PATCH',
          headers: { Authorization: `Bearer ${liveSessB}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Should Not Succeed' }),
        });
        assert.strictEqual(failMeRes.status, 500);
      } finally {
        pg.Client.prototype.query = origClientQuery;
      }
    });
  } finally {
    if (server) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
    if (poolMod) {
      await poolMod.closePool();
    }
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
