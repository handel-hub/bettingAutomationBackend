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
  if (!baseUrl) throw new Error('ABORT: DATABASE_URL not configured');
  const parsed = new URL(baseUrl);
  if (parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
    throw new Error(`ABORT: Refusing non-local DB host "${parsed.hostname}"`);
  }
  const adminUrl = new URL(baseUrl);
  adminUrl.pathname = '/postgres';
  return { baseUrl, adminUrl: adminUrl.toString() };
}

function waitForEvent(ws, predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('WS timeout')); }, timeoutMs);
    const onMsg = (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (predicate(msg)) { cleanup(); resolve(msg); }
      } catch { /* ignore */ }
    };
    const cleanup = () => { clearTimeout(timer); ws.off('message', onMsg); };
    ws.on('message', onMsg);
  });
}

test('Stage 2: Migrations 024-027, CAP_WEB_ACCESS, Unified Seats, Vault Sync, Wisp Ticket & Telemetry', async (t) => {
  const { baseUrl, adminUrl } = getIsolatedAdminConnection();
  const tempDbName = `handel_stage2_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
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
    process.env.KMS_LOCAL_SECRET = 'stage2_kms_secret_0123456789abcdef012345';
    process.env.OTP_HMAC_SECRET = 'stage2_otp_secret_0123456789abcdef012345';
    process.env.WISP_TICKET_SECRET = 'stage2_wisp_secret_0123456789abcdef01234';
    process.env.SEAT_LIMIT_MAX = '1';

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
    const { getKmsAdapter, resetKmsAdapter } = await import('../src/crypto/kms-adapter.mjs');
    resetKmsAdapter();
    await getKmsAdapter().initialize();

    const hashingMod = await import('../src/crypto/hashing.mjs');
    const serverMod = await import('../src/server.mjs');
    wsMod = await import('../src/websocket/server.mjs');
    const ticketMod = await import('../src/domain/proxy/ticket.mjs');
    const { purgeExpiredClientDiagLogs } = await import('../src/jobs/client-diag-purge.mjs');

    httpServer = serverMod.httpServer;
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const addr = /** @type {import('node:net').AddressInfo} */ (httpServer.address());
    const api = `http://127.0.0.1:${addr.port}/api/v1`;
    const wsUrl = `ws://127.0.0.1:${addr.port}/ws/v1/events`;

    const pool = poolMod.getPool();
    const pwHash = await hashingMod.hashPassword('StrongPass123!');

    // Create Pro user (1 seat) and Starter user (1 seat)
    const proEmail = `pro_${Date.now()}@handel.test`;
    const starterEmail = `starter_${Date.now()}@handel.test`;
    const proAcc = (await pool.query(
      `INSERT INTO accounts (email, credentials_hash, status, email_verified_at) VALUES ($1, $2, 'ACTIVE', now()) RETURNING account_id`,
      [proEmail, pwHash]
    )).rows[0].account_id;
    const starterAcc = (await pool.query(
      `INSERT INTO accounts (email, credentials_hash, status, email_verified_at) VALUES ($1, $2, 'ACTIVE', now()) RETURNING account_id`,
      [starterEmail, pwHash]
    )).rows[0].account_id;

    await pool.query(
      `INSERT INTO licenses (account_id, plan_id, status, capabilities, limits, expires_at)
       VALUES ($1, 'pro', 'VALID', '["CAP_AUTOMATION_START","CAP_WEB_ACCESS"]'::jsonb, '{"max_machines":1,"maxBettingAccounts":10}'::jsonb, now() + interval '30 days')`,
      [proAcc]
    );
    await pool.query(
      `INSERT INTO licenses (account_id, plan_id, status, capabilities, limits, expires_at)
       VALUES ($1, 'starter', 'VALID', '["CAP_AUTOMATION_START"]'::jsonb, '{"max_machines":1,"maxBettingAccounts":5}'::jsonb, now() + interval '30 days')`,
      [starterAcc]
    );

    await t.test('Migration 024 seeds CAP_WEB_ACCESS on pro & elite ONLY, fixes billing_interval default', async () => {
      const plansRes = await pool.query(`SELECT plan_id, capabilities FROM plan_entitlements WHERE LOWER(plan_id) IN ('starter','pro','elite')`);
      const byPlan = new Map(plansRes.rows.map((r) => [r.plan_id.toLowerCase(), r.capabilities || []]));
      assert.equal(byPlan.get('starter').includes('CAP_WEB_ACCESS'), false, 'starter must NOT have CAP_WEB_ACCESS');
      assert.equal(byPlan.get('pro').includes('CAP_WEB_ACCESS'), true, 'pro MUST have CAP_WEB_ACCESS');
      assert.equal(byPlan.get('elite').includes('CAP_WEB_ACCESS'), true, 'elite MUST have CAP_WEB_ACCESS');

      const colRes = await pool.query(
        `SELECT column_default FROM information_schema.columns WHERE table_name = 'subscriptions' AND column_name = 'billing_interval'`
      );
      assert.match(String(colRes.rows[0]?.column_default || ''), /monthly/i);
    });

    let portalSessionId = '';
    let webAppSessionId = '';
    let desktopSessionId = '';
    let starterWebAppSessionId = '';

    await t.test('Unified Operational Seat Pool: Portal WEB never uses a seat; WEB_APP & ANDROID share seat limit', async () => {
      // 1. Portal WEB login (does NOT take a seat)
      const portalRes = await fetch(`${api}/auth/init`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: proEmail, password: 'StrongPass123!', clientType: 'WEB' })
      });
      assert.strictEqual(portalRes.status, 200);
      const portalBody = await portalRes.json();
      assert.strictEqual(portalBody.sessionType, 'WEB');
      portalSessionId = portalBody.sessionId;

      // 2. WEB_APP device A login (takes the 1 operational seat)
      const appARes = await fetch(`${api}/auth/init`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: proEmail, password: 'StrongPass123!', clientType: 'WEB_APP', deviceId: 'web-dev-A', deviceName: 'Chrome Laptop' })
      });
      assert.strictEqual(appARes.status, 200);
      const appABody = await appARes.json();
      assert.strictEqual(appABody.sessionType, 'WEB_APP');
      assert.strictEqual(appABody.webAppAllowed, true);
      webAppSessionId = appABody.sessionId;

      // 3. Second distinct operational device (WEB_APP or ANDROID) blocked by 1-seat cap
      const appBRes = await fetch(`${api}/auth/init`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: proEmail, password: 'StrongPass123!', clientType: 'ANDROID', deviceId: 'android-dev-B', deviceName: 'Pixel 9' })
      });
      assert.strictEqual(appBRes.status, 403);
      const appBBody = await appBRes.json();
      assert.strictEqual(appBBody.error?.code, 'SEAT_LIMIT_EXCEEDED');
      assert.ok(appBBody.recoveryToken, 'Expected seat recovery token');

      // 4. Same deviceId re-login replaces its own session cleanly
      const appAReRes = await fetch(`${api}/auth/init`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: proEmail, password: 'StrongPass123!', clientType: 'WEB_APP', deviceId: 'web-dev-A', deviceName: 'Chrome Laptop' })
      });
      assert.strictEqual(appAReRes.status, 200);
      webAppSessionId = (await appAReRes.json()).sessionId;

      // 5. Portal WEB can STILL sign in while operational seat is full
      const portal2 = await fetch(`${api}/auth/init`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: proEmail, password: 'StrongPass123!', clientType: 'WEB' })
      });
      assert.strictEqual(portal2.status, 200);

      // 6. Starter WEB_APP signs in with webAppAllowed: false
      const stRes = await fetch(`${api}/auth/init`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: starterEmail, password: 'StrongPass123!', clientType: 'WEB_APP', deviceId: 'st-dev-1' })
      });
      assert.strictEqual(stRes.status, 200);
      const stBody = await stRes.json();
      assert.strictEqual(stBody.webAppAllowed, false);
      starterWebAppSessionId = stBody.sessionId;
    });

    await t.test('WEB_APP renewal, /me/entitlements & Wisp ticket minting/verification enforce CAP_WEB_ACCESS and tier', async () => {
      // Entitlements snapshot
      const entPro = await fetch(`${api}/me/entitlements`, { headers: { Authorization: `Bearer ${webAppSessionId}` } });
      assert.strictEqual(entPro.status, 200);
      const entProBody = await entPro.json();
      assert.strictEqual(entProBody.webAppAllowed, true);
      assert.strictEqual(entProBody.clientClass, 'OPERATIONAL');

      const entSt = await fetch(`${api}/me/entitlements`, { headers: { Authorization: `Bearer ${starterWebAppSessionId}` } });
      const entStBody = await entSt.json();
      assert.strictEqual(entStBody.webAppAllowed, false);

      // Renew: pro WEB_APP OK, Portal WEB 403, starter WEB_APP 403
      const renewOk = await fetch(`${api}/sessions/web-app/renew`, { method: 'POST', headers: { Authorization: `Bearer ${webAppSessionId}` } });
      assert.strictEqual(renewOk.status, 200);
      assert.strictEqual((await renewOk.json()).webAppAllowed, true);

      const renewPortal = await fetch(`${api}/sessions/web-app/renew`, { method: 'POST', headers: { Authorization: `Bearer ${portalSessionId}` } });
      assert.strictEqual(renewPortal.status, 403);
      assert.strictEqual((await renewPortal.json()).error?.code, 'WEB_APP_SESSION_REQUIRED');

      const renewStarter = await fetch(`${api}/sessions/web-app/renew`, { method: 'POST', headers: { Authorization: `Bearer ${starterWebAppSessionId}` } });
      assert.strictEqual(renewStarter.status, 403);
      assert.strictEqual((await renewStarter.json()).error?.code, 'BE_PERM_ENTITLEMENT_EXCEEDED');

      // Wisp ticket: pro WEB_APP OK & stateless verify; Portal WEB 403; starter 403; tamper rejected
      const tktPortal = await fetch(`${api}/proxy/ticket`, { method: 'POST', headers: { Authorization: `Bearer ${portalSessionId}` } });
      assert.strictEqual(tktPortal.status, 403);

      const tktStarter = await fetch(`${api}/proxy/ticket`, { method: 'POST', headers: { Authorization: `Bearer ${starterWebAppSessionId}` } });
      assert.strictEqual(tktStarter.status, 403);

      const tktRes = await fetch(`${api}/proxy/ticket`, { method: 'POST', headers: { Authorization: `Bearer ${webAppSessionId}` } });
      assert.strictEqual(tktRes.status, 200);
      assert.strictEqual(tktRes.headers.get('cache-control'), 'no-store');
      const { ticket } = await tktRes.json();
      const verified = ticketMod.verifyWispTicket(ticket);
      assert.strictEqual(verified.valid, true);
      if (verified.valid) assert.strictEqual(verified.claims.sub, proAcc);

      const tampered = ticketMod.verifyWispTicket(ticket.slice(0, -2) + 'xx');
      assert.strictEqual(tampered.valid, false);
    });

    await t.test('Cloud Sportsbook Vault: PIN+password encryption, cross-device hydration, expectedRevision & metadata-only WS', async () => {
      // Seed a DESKTOP session for cross-device hydration verification
      const m = (await pool.query(
        `INSERT INTO machines (account_id, installation_id, public_key_hex, descriptor, status)
         VALUES ($1, $2, $3, '{}'::jsonb, 'REGISTERED') RETURNING machine_id`,
        [proAcc, `inst_s2_${Date.now()}`, crypto.randomBytes(32).toString('hex')]
      )).rows[0].machine_id;
      desktopSessionId = (await pool.query(
        `INSERT INTO sessions (account_id, machine_id, session_type, status, renew_after, expires_at)
         VALUES ($1, $2, 'DESKTOP', 'AUTHENTICATED', now() + interval '1 hour', now() + interval '2 hours') RETURNING session_id`,
        [proAcc, m]
      )).rows[0].session_id;

      // Portal WEB blocked from vault
      const portalSnap = await fetch(`${api}/vault/snapshot`, { headers: { Authorization: `Bearer ${portalSessionId}` } });
      assert.strictEqual(portalSnap.status, 403);
      assert.strictEqual((await portalSnap.json()).error?.code, 'OPERATIONAL_SESSION_REQUIRED');

      // Connect WS for both Portal WEB and DESKTOP
      const portalWs = new WebSocket(`${wsUrl}?token=${portalSessionId}`);
      const deskWs = new WebSocket(`${wsUrl}?token=${desktopSessionId}`);
      await Promise.all([
        waitForEvent(portalWs, (msg) => msg.eventType === 'app:state'),
        waitForEvent(deskWs, (msg) => msg.eventType === 'app:state'),
      ]);
      let portalGotVaultEvt = false;
      portalWs.on('message', (raw) => {
        if (raw.toString().includes('vault:updated')) portalGotVaultEvt = true;
      });
      const deskVaultPromise = waitForEvent(deskWs, (msg) => msg.eventType === 'vault:updated');

      // WEB_APP creates account with password + 4-digit PIN
      const createRes = await fetch(`${api}/vault/accounts`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${webAppSessionId}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: 'Sporty Main',
          platformDisplayName: 'SportyBet',
          accountUsername: '08012345678',
          accountPassword: 'SuperSecretBetPassword!',
          accountPin: '4821',
          currency: 'NGN',
        })
      });
      assert.strictEqual(createRes.status, 201);
      const created = await createRes.json();
      assert.strictEqual(created.vaultRevision, 2);

      // Verify metadata-only WS event reaches DESKTOP and NOT Portal WEB, and leaks NO password/PIN
      const deskEvt = await deskVaultPromise;
      assert.strictEqual(deskEvt.payload.vaultRevision, 2);
      assert.strictEqual(deskEvt.payload.action, 'ACCOUNT_CREATED');
      assert.equal(JSON.stringify(deskEvt).includes('SuperSecretBetPassword'), false);
      assert.equal(JSON.stringify(deskEvt).includes('4821'), false);
      await new Promise((r) => setTimeout(r, 120));
      assert.strictEqual(portalGotVaultEvt, false);

      // Confirm DB stores ciphertext (not plaintext)
      const dbRow = (await pool.query(
        `SELECT account_password_encrypted, account_pin_encrypted FROM betting_accounts WHERE id = $1`,
        [created.account.id]
      )).rows[0];
      assert.strictEqual(typeof dbRow.account_password_encrypted, 'string');
      assert.strictEqual(typeof dbRow.account_pin_encrypted, 'string');
      assert.ok(dbRow.account_password_encrypted.length > 10);
      assert.ok(dbRow.account_pin_encrypted.length > 4);
      assert.equal(dbRow.account_password_encrypted.includes('SuperSecret'), false);
      assert.equal(dbRow.account_pin_encrypted.includes('4821'), false);

      // DESKTOP hydrates snapshot cleanly with decrypted password + PIN + no-store
      const snapRes = await fetch(`${api}/vault/snapshot`, { headers: { Authorization: `Bearer ${desktopSessionId}` } });
      assert.strictEqual(snapRes.status, 200);
      assert.strictEqual(snapRes.headers.get('cache-control'), 'no-store');
      const snap = await snapRes.json();
      assert.strictEqual(snap.vaultRevision, 2);
      assert.strictEqual(snap.accounts[0].accountPassword, 'SuperSecretBetPassword!');
      assert.strictEqual(snap.accounts[0].accountPin, '4821');

      // Stale expectedRevision rejected with 409 VAULT_REVISION_CONFLICT
      const conflictRes = await fetch(`${api}/vault/accounts/${created.account.id}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${desktopSessionId}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: 'Stale Write', expectedRevision: 1 })
      });
      assert.strictEqual(conflictRes.status, 409);
      assert.strictEqual((await conflictRes.json()).error?.code, 'VAULT_REVISION_CONFLICT');

      // Valid PATCH + DELETE bump revision
      const patchRes = await fetch(`${api}/vault/accounts/${created.account.id}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${desktopSessionId}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: 'Sporty Updated', accountPin: '9912', expectedRevision: 2 })
      });
      assert.strictEqual(patchRes.status, 200);
      assert.strictEqual((await patchRes.json()).vaultRevision, 3);

      const delRes = await fetch(`${api}/vault/accounts/${created.account.id}?expectedRevision=3`, {
        method: 'DELETE', headers: { Authorization: `Bearer ${webAppSessionId}` }
      });
      assert.strictEqual(delRes.status, 200);
      assert.strictEqual((await delRes.json()).vaultRevision, 4);

      portalWs.close();
      deskWs.close();
    });

    await t.test('Telemetry: bet-logs idempotency/masking & client-logs batch/purge', async () => {
      // Portal WEB blocked from bet-logs
      const portalBet = await fetch(`${api}/telemetry/bet-logs`, {
        method: 'POST', headers: { Authorization: `Bearer ${portalSessionId}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ slot: 'a1', src: 'master', res: 'ok', mode: 'direct' })
      });
      assert.strictEqual(portalBet.status, 403);

      const betPayload = {
        clientEventId: 'evt-bet-123',
        slot: 'a1', src: 'master', res: 'ACCEPTED', mode: 'direct',
        msg: 'Placed on 08012345678 OK', ms: 142, stake: 500, sels: 1, odds: 2.15
      };
      const b1 = await fetch(`${api}/telemetry/bet-logs`, {
        method: 'POST', headers: { Authorization: `Bearer ${webAppSessionId}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ bet: betPayload })
      });
      assert.strictEqual(b1.status, 201);
      assert.strictEqual((await b1.json()).idempotent, false);

      const b2 = await fetch(`${api}/telemetry/bet-logs`, {
        method: 'POST', headers: { Authorization: `Bearer ${webAppSessionId}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ bet: betPayload })
      });
      assert.strictEqual(b2.status, 200);
      assert.strictEqual((await b2.json()).idempotent, true);

      const listRes = await fetch(`${api}/telemetry/bet-logs`, { headers: { Authorization: `Bearer ${desktopSessionId}` } });
      const listBody = await listRes.json();
      assert.strictEqual(listBody.entries.length, 1);
      assert.equal(listBody.entries[0].message.includes('08012345678'), false);

      // Client diag logs
      const dRes = await fetch(`${api}/telemetry/client-logs`, {
        method: 'POST', headers: { Authorization: `Bearer ${webAppSessionId}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          entries: [{
            level: 'ERROR', component: 'proxy', operation: 'wisp.connect',
            event: 'failed', message: 'Authorization Bearer secretToken123 failed', slotId: 'a1'
          }]
        })
      });
      assert.strictEqual(dRes.status, 200);
      assert.strictEqual((await dRes.json()).accepted, 1);

      const dList = await (await fetch(`${api}/telemetry/client-logs?slotId=a1`, {
        headers: { Authorization: `Bearer ${webAppSessionId}` }
      })).json();
      assert.strictEqual(dList.entries.length, 1);
      assert.equal(dList.entries[0].message.includes('secretToken123'), false);

      // Backdate & verify purge job
      await pool.query(`UPDATE client_diagnostic_logs SET created_at = now() - interval '20 days'`);
      const purged = await purgeExpiredClientDiagLogs(pool, 14);
      assert.strictEqual(purged, 1);
    });
  } finally {
    if (wsMod) try { wsMod.closeWebSocketServer(); } catch { /* ignore */ }
    if (httpServer && httpServer.listening) await new Promise((resolve) => httpServer.close(resolve));
    if (poolMod) try { await poolMod.closePool(); } catch { /* ignore */ }
    if (dbCreated) {
      await adminClient.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [tempDbName]);
      await adminClient.query(`DROP DATABASE IF EXISTS "${tempDbName}"`);
    }
    await adminClient.end();
  }
});
