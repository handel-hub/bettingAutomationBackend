// @ts-check
import 'dotenv/config';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { WebSocket } from 'ws';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

if (!process.env.KMS_LOCAL_SECRET || process.env.KMS_LOCAL_SECRET.length < 16) {
  process.env.KMS_LOCAL_SECRET = 'test-kms-local-secret-ecosystem-e2e-16+';
}
if (!process.env.WISP_TICKET_SECRET || process.env.WISP_TICKET_SECRET.length < 16) {
  process.env.WISP_TICKET_SECRET = 'test-wisp-ticket-secret-ecosystem-e2e-16+';
}
process.env.NODE_ENV = 'test';
process.env.ALLOW_TEST_PAYMENT_STUB = 'true';
process.env.PAYMENT_PROVIDER = 'stub';

const { Client } = pg;

function getAdminUrl() {
  const base = process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/postgres';
  const u = new URL(base);
  u.pathname = '/postgres';
  return u.toString();
}

function buildDbUrl(dbName) {
  const base = process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/postgres';
  const u = new URL(base);
  u.pathname = `/${dbName}`;
  return u.toString();
}

async function applyMigrations(dbUrl) {
  const migrationsDir = path.join(ROOT_DIR, 'migrations');
  const files = fs.readdirSync(migrationsDir)
    .filter((f) => /^\d+.*\.sql$/i.test(f))
    .sort();
  const client = new Client({ connectionString: dbUrl });
  await client.connect();
  try {
    for (const file of files) {
      const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
      await client.query(sql);
    }
  } finally {
    await client.end();
  }
}

function waitForWsEvent(ws, matchTopic, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMsg);
      reject(new Error(`Timed out waiting for WS topic "${matchTopic}"`));
    }, timeoutMs);
    function onMsg(raw) {
      try {
        const parsed = JSON.parse(raw.toString());
        if (parsed.eventType === matchTopic || parsed.topic === matchTopic) {
          clearTimeout(timer);
          ws.off('message', onMsg);
          resolve(parsed);
        }
      } catch {
        // ignore non-JSON
      }
    }
    ws.on('message', onMsg);
  });
}

function openAuthenticatedWs(baseWsUrl, sessionId) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${baseWsUrl}/ws/v1/events?session=${encodeURIComponent(sessionId)}`);
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error('WS handshake timeout'));
    }, 4000);
    ws.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    ws.on('message', (raw) => {
      try {
        const parsed = JSON.parse(raw.toString());
        if (parsed.eventType === 'app:state' || parsed.topic === 'app:state') {
          clearTimeout(timer);
          resolve(ws);
        }
      } catch {
        // ignore
      }
    });
  });
}

let tempDbName;
let httpServer;
let getPool;
let closePool;
let baseUrl;
let baseWsUrl;

before(async () => {
  tempDbName = `handel_eco_e2e_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const admin = new Client({ connectionString: getAdminUrl() });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${tempDbName}"`);
  await admin.end();

  const tempUrl = buildDbUrl(tempDbName);
  process.env.DATABASE_URL = tempUrl;
  await applyMigrations(tempUrl);

  const conn = await import('../src/persistence/connection.mjs');
  getPool = conn.getPool;
  closePool = conn.closePool;

  const kms = await import('../src/crypto/kms-adapter.mjs');
  kms.resetKmsAdapter();
  await kms.getKmsAdapter().initialize();

  const srv = await import('../src/server.mjs');
  httpServer = srv.httpServer;
  if (!httpServer.listening) {
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve(null)));
  }
  const addr = httpServer.address();
  const port = typeof addr === 'object' && addr ? addr.port : 3098;
  baseUrl = `http://127.0.0.1:${port}`;
  baseWsUrl = `ws://127.0.0.1:${port}`;
});

after(async () => {
  if (httpServer?.listening) {
    if (typeof httpServer.closeAllConnections === 'function') {
      httpServer.closeAllConnections();
    }
    await new Promise((resolve) => httpServer.close(resolve));
  }
  if (closePool) await closePool();

  if (tempDbName) {
    const admin = new Client({ connectionString: getAdminUrl() });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS "${tempDbName}" WITH (FORCE)`);
    await admin.end();
  }
});

test('Ecosystem E2E: Desktop <-> Backend <-> Web App cloud vault sync, WS isolation, last_bet_* parity, and delete reconciliation', async () => {
  const pool = getPool();
  const accountId = crypto.randomUUID();
  const desktopMachineId = crypto.randomUUID();
  const webAppMachineId = crypto.randomUUID();
  const desktopSessionId = crypto.randomUUID();
  const webAppSessionId = crypto.randomUUID();
  const portalSessionId = crypto.randomUUID();

  // Seed entitled pro operator with CAP_WEB_ACCESS
  await pool.query(
    `INSERT INTO accounts (account_id, email, credentials_hash, status, email_verified_at)
     VALUES ($1, $2, 'hash_eco_e2e', 'ACTIVE', now())`,
    [accountId, `eco_${Date.now()}@handel.test`]
  );
  await pool.query(
    `INSERT INTO licenses (account_id, plan_id, status, expires_at, capabilities, limits)
     VALUES ($1, 'pro', 'VALID', now() + interval '30 days', $2::jsonb, $3::jsonb)`,
    [
      accountId,
      JSON.stringify(['CAP_EXECUTE', 'CAP_WEB_ACCESS', 'CAP_ACCOUNT_MANAGE', 'CAP_TELEMETRY_WRITE']),
      JSON.stringify({ maxBettingAccounts: 10, maxSessions: 5 })
    ]
  );

  // Create DESKTOP, WEB_APP, and Portal WEB sessions
  const pubHex = crypto.randomBytes(32).toString('hex');
  await pool.query(
    `INSERT INTO machines (machine_id, account_id, installation_id, public_key_hex, descriptor, status, machine_generation, client_platform)
     VALUES ($1, $3, $4, $5, '{}'::jsonb, 'REGISTERED', 1, 'DESKTOP'),
            ($2, $3, $6, $7, '{}'::jsonb, 'REGISTERED', 1, 'WEB_APP')`,
    [desktopMachineId, webAppMachineId, accountId, `inst_d_${Date.now()}`, pubHex, `inst_w_${Date.now()}`, crypto.randomBytes(32).toString('hex')]
  );
  await pool.query(
    `INSERT INTO sessions (session_id, account_id, machine_id, session_type, session_generation, status, renew_after, expires_at)
     VALUES ($1, $4, $5, 'DESKTOP', 1, 'AUTHENTICATED', now() + interval '12 hours', now() + interval '1 day'),
            ($2, $4, $6, 'WEB_APP', 1, 'AUTHENTICATED', now() + interval '12 hours', now() + interval '1 day'),
            ($3, $4, NULL, 'WEB', 1, 'AUTHENTICATED', now() + interval '12 hours', now() + interval '1 day')`,
    [desktopSessionId, webAppSessionId, portalSessionId, accountId, desktopMachineId, webAppMachineId]
  );

  const desktopHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${desktopSessionId}` };
  const webAppHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${webAppSessionId}` };
  const portalHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${portalSessionId}` };

  // 1. Portal WEB session is blocked (403) from cloud vault snapshot
  const portalSnap = await fetch(`${baseUrl}/api/v1/vault/snapshot`, { headers: portalHeaders });
  assert.strictEqual(portalSnap.status, 403, 'Portal WEB session must be blocked from /vault/snapshot');

  // 2. Connect WS clients for DESKTOP, WEB_APP, and Portal WEB
  const desktopWs = await openAuthenticatedWs(baseWsUrl, desktopSessionId);
  const webAppWs = await openAuthenticatedWs(baseWsUrl, webAppSessionId);
  const portalWs = await openAuthenticatedWs(baseWsUrl, portalSessionId);

  let portalReceivedVaultEvent = false;
  portalWs.on('message', (raw) => {
    try {
      const p = JSON.parse(raw.toString());
      if (p.eventType === 'vault:updated' || p.topic === 'vault:updated') {
        portalReceivedVaultEvent = true;
      }
    } catch {}
  });

  try {
    // 3. Desktop creates SportyBet account with secret password + 4-digit PIN
    const secretPass = 'SuperSecretBetPass!99';
    const secretPin = '4821';
    const wsPromise = waitForWsEvent(webAppWs, 'vault:updated');

    const createRes = await fetch(`${baseUrl}/api/v1/vault/accounts`, {
      method: 'POST',
      headers: desktopHeaders,
      body: JSON.stringify({
        label: 'Main Sporty',
        platformDisplayName: 'SportyBet',
        accountUsername: '08031234567',
        accountPassword: secretPass,
        accountPin: secretPin,
        currency: 'NGN'
      })
    });
    assert.strictEqual(createRes.status, 201, 'Desktop must create vault account');
    const created = await createRes.json();
    assert.ok(created.vaultRevision >= 2);
    const createdId = created.account.id;

    // 3a. Verify Web App receives metadata-only vault:updated with NO plaintext secrets
    const wsEvent = await wsPromise;
    const rawWsEvent = JSON.stringify(wsEvent);
    assert.strictEqual(wsEvent.payload?.vaultRevision ?? wsEvent.vaultRevision, created.vaultRevision);
    assert.ok(!rawWsEvent.includes(secretPass), 'WS vault:updated must never contain password');
    assert.ok(!rawWsEvent.includes(secretPin), 'WS vault:updated must never contain PIN');

    // 3b. Verify PostgreSQL stores encrypted ciphertext, never plaintext
    const dbRow = await pool.query(
      `SELECT account_password_encrypted, account_pin_encrypted FROM betting_accounts WHERE id = $1`,
      [createdId]
    );
    assert.ok(!String(dbRow.rows[0].account_password_encrypted).includes(secretPass));
    assert.ok(!String(dbRow.rows[0].account_pin_encrypted).includes(secretPin));

    // 4. Web App hydrates full snapshot over HTTPS with Cache-Control: no-store
    const snapRes = await fetch(`${baseUrl}/api/v1/vault/snapshot`, { headers: webAppHeaders });
    assert.strictEqual(snapRes.status, 200);
    assert.match(String(snapRes.headers.get('cache-control') || ''), /no-store/i);
    const snap = await snapRes.json();
    assert.strictEqual(snap.vaultRevision, created.vaultRevision);
    assert.strictEqual(snap.accounts.length, 1);
    assert.strictEqual(snap.accounts[0].accountPassword, secretPass);
    assert.strictEqual(snap.accounts[0].accountPin, secretPin);

    // 5. Optimistic concurrency conflict (stale expectedRevision -> 409)
    const conflictRes = await fetch(`${baseUrl}/api/v1/vault/accounts/${createdId}`, {
      method: 'PATCH',
      headers: webAppHeaders,
      body: JSON.stringify({ label: 'Stale Edit', expectedRevision: 1 })
    });
    assert.strictEqual(conflictRes.status, 409);

    // 6. Desktop reports bet log referencing bettingAccountId -> updates last_bet_* in vault snapshot
    const betLogPayload = {
      clientEventId: `eco-bet-${Date.now()}`,
      bettingAccountId: createdId,
      slot: 'S1',
      src: 'mirror',
      res: 'PLACED',
      mode: 'mirror',
      ms: 412,
      stake: 1500,
      currency: 'NGN',
      sels: 2,
      odds: 2.35
    };
    const betRes1 = await fetch(`${baseUrl}/api/v1/telemetry/bet-logs`, {
      method: 'POST',
      headers: desktopHeaders,
      body: JSON.stringify(betLogPayload)
    });
    assert.strictEqual(betRes1.status, 201);

    // Duplicate clientEventId is idempotent (200)
    const betRes2 = await fetch(`${baseUrl}/api/v1/telemetry/bet-logs`, {
      method: 'POST',
      headers: desktopHeaders,
      body: JSON.stringify(betLogPayload)
    });
    assert.strictEqual(betRes2.status, 200);
    const betJson2 = await betRes2.json();
    assert.strictEqual(betJson2.idempotent, true);

    // Web App snapshot now carries lastBetAt, lastBetSource, lastBetLatencyMs
    const snapAfterBet = await (await fetch(`${baseUrl}/api/v1/vault/snapshot`, { headers: webAppHeaders })).json();
    assert.ok(snapAfterBet.accounts[0].lastBetAt, 'lastBetAt must be populated after bet-log');
    assert.strictEqual(snapAfterBet.accounts[0].lastBetSource, 'mirror');
    assert.strictEqual(snapAfterBet.accounts[0].lastBetLatencyMs, 412);

    // 7. Multi-sportsbook support: create a second platform account
    const secondRes = await fetch(`${baseUrl}/api/v1/vault/accounts`, {
      method: 'POST',
      headers: webAppHeaders,
      body: JSON.stringify({
        label: 'Backup Bet9ja',
        platformDisplayName: 'Bet9ja',
        accountUsername: 'backup_user',
        accountPassword: 'SecondPassword!22',
        currency: 'NGN'
      })
    });
    assert.strictEqual(secondRes.status, 201);
    const secondCreated = await secondRes.json();

    const multiSnap = await (await fetch(`${baseUrl}/api/v1/vault/snapshot`, { headers: desktopHeaders })).json();
    assert.strictEqual(multiSnap.accounts.length, 2, 'Snapshot must include accounts across multiple sportsbooks');

    // 8. Cross-device delete: Web App deletes SportyBet account; Desktop receives ACCOUNT_DELETED
    const delWsPromise = waitForWsEvent(desktopWs, 'vault:updated');
    const delRes = await fetch(
      `${baseUrl}/api/v1/vault/accounts/${createdId}?expectedRevision=${secondCreated.vaultRevision}`,
      { method: 'DELETE', headers: webAppHeaders }
    );
    assert.strictEqual(delRes.status, 200);
    const delEvent = await delWsPromise;
    assert.strictEqual(delEvent.payload?.action ?? delEvent.action, 'ACCOUNT_DELETED');

    const finalSnap = await (await fetch(`${baseUrl}/api/v1/vault/snapshot`, { headers: desktopHeaders })).json();
    assert.strictEqual(finalSnap.accounts.length, 1);
    assert.strictEqual(finalSnap.accounts[0].platformDisplayName, 'Bet9ja');

    // Confirm Portal WEB WS never received any vault:updated events
    await new Promise((r) => setTimeout(r, 150));
    assert.strictEqual(portalReceivedVaultEvent, false, 'Portal WEB WS must never receive vault:updated');
  } finally {
    desktopWs.close();
    webAppWs.close();
    portalWs.close();
  }
});
