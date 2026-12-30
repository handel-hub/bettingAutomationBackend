// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import pg from 'pg';
import { WebSocket } from 'ws';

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

function waitForEvent(ws, predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for WebSocket message'));
    }, timeoutMs);
    const onMessage = (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (predicate(msg)) {
        cleanup();
        resolve(msg);
      }
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      clearTimeout(timer);
      ws.off('message', onMessage);
      ws.off('error', onError);
    };
    ws.on('message', onMessage);
    ws.on('error', onError);
  });
}

test('Stage 1: Client-Tier Isolation, Fail-Closed Licensing, WS Filtering & Metrics', async (t) => {
  const { baseUrl, adminUrl, configuredDbName } = getIsolatedAdminConnection();
  const tempDbName = `handel_stage1_iso_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  if (tempDbName === configuredDbName) {
    throw new Error('ABORT: Test DB name collided with configured DB.');
  }

  const adminClient = new pg.Client({ connectionString: adminUrl });
  await adminClient.connect();
  let dbCreated = false;
  let httpServer = null;
  let poolMod = null;
  let wsMod = null;

  try {
    await adminClient.query(`CREATE DATABASE "${tempDbName}"`);
    dbCreated = true;

    const testUrl = new URL(baseUrl);
    testUrl.pathname = `/${tempDbName}`;

    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = testUrl.toString();
    process.env.PAYMENT_PROVIDER = 'stub';
    process.env.ALLOW_TEST_PAYMENT_STUB = 'true';
    process.env.KMS_LOCAL_SECRET = 'stage1_test_kms_secret_0123456789abcdef';
    process.env.OTP_HMAC_SECRET = 'stage1_test_otp_secret_0123456789abcdef';
    process.env.TRUST_PROXY_HOPS = '1';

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

    const { resetConfigCache } = await import('../src/config/index.mjs');
    resetConfigCache();

    poolMod = await import('../src/persistence/connection.mjs');
    const serverMod = await import('../src/server.mjs');
    wsMod = await import('../src/websocket/server.mjs');
    const authMw = await import('../src/api/middleware/operator-auth.mjs');
    const licMod = await import('../src/domain/licensing/service.mjs');
    const { metrics } = await import('../src/utils/metrics.mjs');

    httpServer = serverMod.httpServer;
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const addr = /** @type {import('node:net').AddressInfo} */ (httpServer.address());
    const apiBase = `http://127.0.0.1:${addr.port}`;
    const wsBase = `ws://127.0.0.1:${addr.port}/ws/v1/events`;

    const pool = poolMod.getPool();
    const accRes = await pool.query(
      `INSERT INTO accounts (email, credentials_hash, status, email_verified_at)
       VALUES ($1, 'dummy-hash', 'ACTIVE', now())
       RETURNING account_id`,
      [`stage1_${Date.now()}@handel.test`]
    );
    const accountId = accRes.rows[0].account_id;
    await pool.query(`INSERT INTO operator_settings (account_id, name) VALUES ($1, 'Stage 1 User')`, [accountId]);
    await pool.query(
      `INSERT INTO licenses (account_id, plan_id, status, capabilities, limits, expires_at)
       VALUES ($1, 'pro', 'VALID', '["CAP_AUTOMATION_START"]'::jsonb, '{"maxBettingAccounts": 10}'::jsonb, now() + interval '30 days')`,
      [accountId]
    );

    const webSessRes = await pool.query(
      `INSERT INTO sessions (account_id, machine_id, session_type, status, renew_after, expires_at)
       VALUES ($1, NULL, 'WEB', 'AUTHENTICATED', now() + interval '1 hour', now() + interval '1 day')
       RETURNING session_id`,
      [accountId]
    );
    const webSessionId = webSessRes.rows[0].session_id;

    const machRes = await pool.query(
      `INSERT INTO machines (account_id, installation_id, public_key_hex, descriptor, status)
       VALUES ($1, $2, $3, '{}'::jsonb, 'REGISTERED')
       RETURNING machine_id`,
      [accountId, `inst_stage1_${Date.now()}`, crypto.randomBytes(32).toString('hex')]
    );
    const deskSessRes = await pool.query(
      `INSERT INTO sessions (account_id, machine_id, session_type, status, renew_after, expires_at)
       VALUES ($1, $2, 'DESKTOP', 'AUTHENTICATED', now() + interval '1 hour', now() + interval '2 hours')
       RETURNING session_id`,
      [accountId, machRes.rows[0].machine_id]
    );
    const desktopSessionId = deskSessRes.rows[0].session_id;

    await t.test('isOperationalSessionType classifies client tiers accurately', () => {
      assert.strictEqual(authMw.isOperationalSessionType('DESKTOP'), true);
      assert.strictEqual(authMw.isOperationalSessionType('WEB_APP'), true);
      assert.strictEqual(authMw.isOperationalSessionType('ANDROID'), true);
      assert.strictEqual(authMw.isOperationalSessionType('WEB'), false);
      assert.strictEqual(authMw.isOperationalSessionType('ADMIN'), false);
      assert.strictEqual(authMw.isOperationalSessionType(null), false);
    });

    await t.test('Express trust proxy honors TRUST_PROXY_HOPS', () => {
      assert.strictEqual(serverMod.app.get('trust proxy'), 1);
    });

    await t.test('Portal WEB session allowed on /me but rejected on operational & desktop routes', async () => {
      const headers = { Authorization: `Bearer ${webSessionId}` };

      const meRes = await fetch(`${apiBase}/api/v1/me`, { headers });
      assert.strictEqual(meRes.status, 200);

      const snapRes = await fetch(`${apiBase}/api/v1/automation/snapshot`, { headers });
      assert.strictEqual(snapRes.status, 403);
      assert.strictEqual((await snapRes.json()).error?.code, 'OPERATIONAL_SESSION_REQUIRED');

      const accListRes = await fetch(`${apiBase}/api/v1/accounts`, { headers });
      assert.strictEqual(accListRes.status, 403);
      assert.strictEqual((await accListRes.json()).error?.code, 'OPERATIONAL_SESSION_REQUIRED');

      const accCreateRes = await fetch(`${apiBase}/api/v1/accounts`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Blocked', platformDisplayName: 'SportyBet', accountUsername: '08000000000', accountPassword: 'secret' })
      });
      assert.strictEqual(accCreateRes.status, 403);
      assert.strictEqual((await accCreateRes.json()).error?.code, 'OPERATIONAL_SESSION_REQUIRED');

      const injRes = await fetch(`${apiBase}/api/v1/injectors/latest?appVersion=1.0.0`, { headers });
      assert.strictEqual(injRes.status, 403);
      assert.strictEqual((await injRes.json()).error?.code, 'DESKTOP_SESSION_REQUIRED');
    });

    await t.test('Operational DESKTOP session succeeds on snapshot & accounts with Cache-Control: no-store', async () => {
      const headers = { Authorization: `Bearer ${desktopSessionId}` };

      const snapRes = await fetch(`${apiBase}/api/v1/automation/snapshot`, { headers });
      assert.strictEqual(snapRes.status, 200);
      assert.strictEqual(snapRes.headers.get('cache-control'), 'no-store');

      const accListRes = await fetch(`${apiBase}/api/v1/accounts`, { headers });
      assert.strictEqual(accListRes.status, 200);
      assert.strictEqual(accListRes.headers.get('cache-control'), 'no-store');
    });

    await t.test('assertActiveLicense fails closed for nonexistent accountId', async () => {
      await assert.rejects(
        () => licMod.assertActiveLicense(pool, crypto.randomUUID()),
        (err) => err && err.status === 403 && err.code === 'BE_PERM_LICENSE_EXPIRED'
      );
    });

    await t.test('WebSocket tags sessionType, filters broadcasts, and tracks activeWsConnections metric', async () => {
      const beforeCount = metrics.getSnapshot().activeWsConnections || 0;

      const webWs = new WebSocket(`${wsBase}?token=${webSessionId}`);
      const webInitPromise = waitForEvent(webWs, (m) => m.eventType === 'app:state');
      const deskWs = new WebSocket(`${wsBase}?token=${desktopSessionId}`);
      const deskInitPromise = waitForEvent(deskWs, (m) => m.eventType === 'app:state');

      const [webInit, deskInit] = await Promise.all([webInitPromise, deskInitPromise]);
      assert.strictEqual(webInit.payload.sessionType, 'WEB');
      assert.strictEqual(deskInit.payload.sessionType, 'DESKTOP');
      assert.strictEqual(metrics.getSnapshot().activeWsConnections, beforeCount + 2);

      let webGotOperationalEvent = false;
      const webWatch = (raw) => {
        try {
          const msg = JSON.parse(raw.toString());
          if (msg.eventType === 'vault:updated') webGotOperationalEvent = true;
        } catch { /* ignore */ }
      };
      webWs.on('message', webWatch);

      const deskVaultPromise = waitForEvent(deskWs, (m) => m.eventType === 'vault:updated');
      wsMod.broadcast(
        'vault:updated',
        { vaultRevision: 42, action: 'ACCOUNT_UPDATED', accountId: 'acc-1' },
        accountId,
        { targetSessionTypes: authMw.OPERATIONAL_SESSION_TYPES }
      );
      const deskVaultMsg = await deskVaultPromise;
      assert.strictEqual(deskVaultMsg.payload.vaultRevision, 42);

      await new Promise((r) => setTimeout(r, 150));
      webWs.off('message', webWatch);
      assert.strictEqual(webGotOperationalEvent, false, 'Portal WEB socket must NOT receive operational-only vault:updated events');

      const closedWeb = new Promise((r) => webWs.once('close', r));
      const closedDesk = new Promise((r) => deskWs.once('close', r));
      webWs.close();
      deskWs.close();
      await Promise.all([closedWeb, closedDesk]);
      await new Promise((r) => setTimeout(r, 100));
      assert.strictEqual(metrics.getSnapshot().activeWsConnections, beforeCount);
    });
  } finally {
    if (wsMod) {
      try { wsMod.closeWebSocketServer(); } catch { /* ignore */ }
    }
    if (httpServer && httpServer.listening) {
      await new Promise((resolve) => httpServer.close(resolve));
    }
    if (poolMod) {
      try { await poolMod.closePool(); } catch { /* ignore */ }
    }
    if (dbCreated) {
      await adminClient.query(`
        SELECT pg_terminate_backend(pid)
        FROM pg_stat_activity
        WHERE datname = $1 AND pid <> pg_backend_pid()
      `, [tempDbName]);
      await adminClient.query(`DROP DATABASE IF EXISTS "${tempDbName}"`);
    }
    await adminClient.end();
  }
});
