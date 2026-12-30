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

function wsOpen(url, opts = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, opts);
    const timer = setTimeout(() => { ws.terminate(); reject(new Error('WS open timeout')); }, 4000);
    ws.once('open', () => { clearTimeout(timer); resolve(ws); });
    ws.once('error', (err) => { clearTimeout(timer); reject(err); });
  });
}

function wsWaitClose(url, opts = {}) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, opts);
    let settled = false;
    const done = (result) => { if (!settled) { settled = true; clearTimeout(timer); resolve(result); } };
    const timer = setTimeout(() => { try { ws.terminate(); } catch {} done({ code: -1, reason: 'timeout' }); }, 4000);
    ws.once('close', (code, reason) => done({ code, reason: reason.toString() }));
    ws.once('unexpected-response', (_req, res) => done({ code: res.statusCode, reason: 'unexpected-response' }));
    ws.once('error', (err) => done({ code: -2, reason: err.message }));
  });
}

function waitForEvent(ws, predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('WS event timeout')); }, timeoutMs);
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

test('Hostile & Functional Full Backend Endpoint Audit (All Routes + Security + Concurrency)', async (t) => {
  const { baseUrl, adminUrl } = getIsolatedAdminConnection();
  const tempDbName = `handel_hostile_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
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
    process.env.KMS_LOCAL_SECRET = 'hostile_kms_secret_0123456789abcdef01234';
    process.env.OTP_HMAC_SECRET = 'hostile_otp_secret_0123456789abcdef01234';
    process.env.WISP_TICKET_SECRET = 'hostile_wisp_secret_0123456789abcdef0123';
    process.env.CORS_ALLOWED_ORIGINS = 'https://app.handel.bid,https://handel.bid';
    process.env.SITE_URL = 'https://handel.bid';
    process.env.MAX_WS_PER_ACCOUNT = '3';
    process.env.IP_RATE_LIMIT_MAX = '500';
    process.env.AUTH_RATE_LIMIT_MAX = '5';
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
    const adminMod = await import('../src/admin/service.mjs');
    const ticketMod = await import('../src/domain/proxy/ticket.mjs');
    const serverMod = await import('../src/server.mjs');
    wsMod = await import('../src/websocket/server.mjs');

    httpServer = serverMod.httpServer;
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const addr = /** @type {import('node:net').AddressInfo} */ (httpServer.address());
    const root = `http://127.0.0.1:${addr.port}`;
    const api = `${root}/api/v1`;
    const wsUrl = `ws://127.0.0.1:${addr.port}/ws/v1/events`;

    const pool = poolMod.getPool();
    const pw = 'Str0ng!Pass#2026';
    const pwHash = await hashingMod.hashPassword(pw);

    async function seedUser(tag, planId, maxSeats = 1, verified = true) {
      const email = `${tag}_${Date.now()}_${crypto.randomBytes(2).toString('hex')}@handel.test`;
      const accId = (await pool.query(
        `INSERT INTO accounts (email, credentials_hash, status, email_verified_at)
         VALUES ($1, $2, 'ACTIVE', $3) RETURNING account_id`,
        [email, pwHash, verified ? new Date() : null]
      )).rows[0].account_id;
      await pool.query(`INSERT INTO operator_settings (account_id, name) VALUES ($1, $2)`, [accId, `User ${tag}`]);
      if (planId) {
        const caps = planId === 'starter'
          ? ['CAP_AUTOMATION_START']
          : ['CAP_AUTOMATION_START', 'CAP_AUTOMATION_STOP', 'CAP_WEB_ACCESS'];
        await pool.query(
          `INSERT INTO licenses (account_id, plan_id, status, capabilities, limits, expires_at)
           VALUES ($1, $2, 'VALID', $3::jsonb, $4::jsonb, now() + interval '30 days')`,
          [accId, planId, JSON.stringify(caps), JSON.stringify({ max_machines: maxSeats, maxBettingAccounts: 10 })]
        );
      }
      return { email, accountId: accId };
    }

    const userA = await seedUser('usera_pro', 'pro', 1);
    const userB = await seedUser('userb_elite', 'elite', 2);
    const userStarter = await seedUser('starter', 'starter', 1);
    const userUnpaid = await seedUser('unpaid', null, 1);
    const userUnverified = await seedUser('unverified', 'pro', 1, false);

    // Create sessions directly for deterministic hostile tests (also test real /auth/init below)
    async function createSession(accountId, sessionType, opts = {}) {
      let machineId = null;
      if (sessionType === 'DESKTOP') {
        machineId = (await pool.query(
          `INSERT INTO machines (account_id, installation_id, public_key_hex, descriptor, status)
           VALUES ($1, $2, $3, '{}'::jsonb, 'REGISTERED') RETURNING machine_id`,
          [accountId, `inst_${crypto.randomUUID()}`, crypto.randomBytes(32).toString('hex')]
        )).rows[0].machine_id;
      }
      return (await pool.query(
        `INSERT INTO sessions (account_id, machine_id, session_type, status, renew_after, expires_at, device_id)
         VALUES ($1, $2, $3, $4, now() + interval '1 hour', $5, $6) RETURNING session_id`,
        [
          accountId,
          machineId,
          sessionType,
          opts.status || 'AUTHENTICATED',
          opts.expiresAt || new Date(Date.now() + 3600_000),
          opts.deviceId || null,
        ]
      )).rows[0].session_id;
    }

    const aPortal = await createSession(userA.accountId, 'WEB');
    const aWebApp = await createSession(userA.accountId, 'WEB_APP', { deviceId: 'a-web-1' });
    const aDesktop = await createSession(userA.accountId, 'DESKTOP');
    const aExpired = await createSession(userA.accountId, 'WEB_APP', { expiresAt: new Date(Date.now() - 60_000) });
    const aRevoked = await createSession(userA.accountId, 'WEB_APP', { status: 'REVOKED' });
    const bWebApp = await createSession(userB.accountId, 'WEB_APP', { deviceId: 'b-web-1' });
    const starterWebApp = await createSession(userStarter.accountId, 'WEB_APP', { deviceId: 's-web-1' });
    const unpaidWebApp = await createSession(userUnpaid.accountId, 'WEB_APP', { deviceId: 'u-web-1' });

    // Seed SUPER_ADMIN & SUPPORT admins
    const superAdminEmail = `super_${Date.now()}@admin.test`;
    const supportAdminEmail = `support_${Date.now()}@admin.test`;
    const totpSecret = 'JBSWY3DPEHPK3PXP';
    await adminMod.createAdminUser(superAdminEmail, pw, 'SUPER_ADMIN', totpSecret);
    await adminMod.createAdminUser(supportAdminEmail, pw, 'SUPPORT', totpSecret);
    const superCode = adminMod.generateTotp(totpSecret);
    const supportCode = adminMod.generateTotp(totpSecret);
    const superAdminTok = (await adminMod.adminLogin(superAdminEmail, pw, superCode)).sessionId;
    const supportAdminTok = (await adminMod.adminLogin(supportAdminEmail, pw, supportCode)).sessionId;

    // ------------------------------------------------------------------
    await t.test('1. Public, health, catalog, quarantined & unauthenticated guards', async () => {
      for (const p of ['/health', '/health/live', '/health/ready', '/api/v1/system/health', '/api/v1/billing/plans', '/api/v1/apps', '/api/v1/billing/payment-methods']) {
        const res = await fetch(`${root}${p}`);
        assert.strictEqual(res.status, 200, `${p} expected 200, got ${res.status}`);
      }
      assert.strictEqual((await fetch(`${root}/ping`)).status, 200);
      assert.strictEqual((await fetch(`${api}/apps/does-not-exist-xyz`)).status, 404);
      assert.strictEqual((await fetch(`${api}/transfers/initialize`, { method: 'POST' })).status, 404, 'transfers must stay quarantined');
      assert.strictEqual((await fetch(`${root}/metrics`)).status, 401, '/metrics must require admin auth');

      // Every protected route rejects missing, malformed, expired, and revoked tokens
      const protectedProbes = [
        ['GET', '/me'],
        ['GET', '/me/entitlements'],
        ['GET', '/billing'],
        ['GET', '/vault/snapshot'],
        ['GET', '/automation/snapshot'],
        ['GET', '/accounts'],
        ['GET', '/notifications'],
        ['GET', '/settings'],
        ['GET', '/support/snapshot'],
        ['GET', '/platforms'],
        ['GET', '/prelude'],
        ['GET', '/machines'],
        ['GET', '/telemetry/bet-logs'],
        ['GET', '/telemetry/client-logs'],
        ['GET', '/updates/latest'],
        ['GET', '/injectors/latest?appVersion=1.0.0'],
        ['POST', '/proxy/ticket'],
        ['POST', '/sessions/web-app/renew'],
      ];
      for (const [method, p] of protectedProbes) {
        for (const hdr of [
          {},
          { Authorization: 'Bearer not-a-uuid' },
          { Authorization: `Bearer ${aExpired}` },
          { Authorization: `Bearer ${aRevoked}` },
          { Authorization: `Bearer ${crypto.randomUUID()}` },
        ]) {
          const r = await fetch(`${api}${p}`, { method, headers: hdr });
          assert.strictEqual(r.status, 401, `${method} ${p} with ${JSON.stringify(hdr)} expected 401, got ${r.status}`);
        }
      }
    });

    // ------------------------------------------------------------------
    await t.test('2. Auth hostile inputs, unverified login, downgrade prevention, register & rate limit', async () => {
      // Unverified email blocked
      const unv = await fetch(`${api}/auth/init`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: userUnverified.email, password: pw, clientType: 'WEB' })
      });
      assert.strictEqual(unv.status, 403);
      assert.strictEqual((await unv.json()).error?.code, 'EMAIL_NOT_VERIFIED');

      // Malformed / hostile registration
      assert.strictEqual((await fetch(`${api}/auth/register`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'not-an-email', password: pw })
      })).status, 400);
      assert.strictEqual((await fetch(`${api}/auth/register`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'weak@handel.test', password: '123' })
      })).status, 400);

      // Duplicate email rejected
      assert.strictEqual((await fetch(`${api}/auth/register`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: userA.email, password: pw })
      })).status, 409);

      // Forgot-password anti-enumeration always returns 200
      const fp = await fetch(`${api}/auth/forgot-password`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: `ghost_${Date.now()}@handel.test` })
      });
      assert.strictEqual(fp.status, 200);

      // Desktop downgrade attack: unregistered/SQLi/traversal machineId + sessionType: 'WEB'
      for (const badMid of ["' OR 1=1--", '../etc/passwd', 'x'.repeat(200), 'inst_unregistered_999']) {
        const dg = await fetch(`${api}/auth/init`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: userA.email, password: pw, machineId: badMid, sessionType: 'WEB', clientType: 'WEB' })
        });
        assert.ok(dg.status === 400 || dg.status === 403, `Downgrade with "${badMid}" returned ${dg.status}`);
      }

      // Malformed JSON body must return 400 (never crash / 500)
      const badJson = await fetch(`${api}/auth/init`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: '{broken-json'
      });
      assert.strictEqual(badJson.status, 400);

      // Auth account rate limiter trips 429 on repeated wrong passwords for same email
      const targetEmail = `ratelimit_${Date.now()}@handel.test`;
      let saw429 = false;
      for (let i = 0; i < 8; i++) {
        const r = await fetch(`${api}/auth/init`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: targetEmail, password: 'wrong-password', clientType: 'WEB' })
        });
        if (r.status === 429) { saw429 = true; break; }
      }
      assert.strictEqual(saw429, true, 'authAccountRateLimiter must return 429 on brute-force attempts');
    });

    // ------------------------------------------------------------------
    await t.test('3. Concurrent Unified Seat Pool Race & Real Seat Recovery Flow', async () => {
      const raceUser = await seedUser('race_pro', 'pro', 1);
      // Fire 5 simultaneous WEB_APP/ANDROID logins on a 1-seat license
      const results = await Promise.all(
        Array.from({ length: 5 }, (_, idx) =>
          fetch(`${api}/auth/init`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              email: raceUser.email,
              password: pw,
              clientType: idx % 2 === 0 ? 'WEB_APP' : 'ANDROID',
              deviceId: `race-dev-${idx}`,
              deviceName: `Race Device ${idx}`,
            })
          }).then(async (r) => ({ status: r.status, body: await r.json() }))
        )
      );
      const okCount = results.filter((r) => r.status === 200).length;
      const seatExceeded = results.filter((r) => r.status === 403 && r.body.error?.code === 'SEAT_LIMIT_EXCEEDED');
      assert.strictEqual(okCount, 1, `Expected EXACTLY 1 seat winner in race, got ${okCount}`);
      assert.strictEqual(seatExceeded.length, 4, `Expected 4 SEAT_LIMIT_EXCEEDED responses, got ${seatExceeded.length}`);

      // Bogus seat recovery token rejected
      assert.strictEqual((await fetch(`${api}/machines/seat-recovery`, {
        headers: { 'x-seat-recovery-token': 'sr_bogus_token' }
      })).status, 401);

      // Among concurrent rejections, exactly the latest-issued recovery token stays active; older ones are revoked.
      let activeRecStatus = 0;
      for (const rej of seatExceeded) {
        assert.ok(rej.body.recoveryToken, 'Expected recoveryToken on SEAT_LIMIT_EXCEEDED');
        const check = await fetch(`${api}/machines/seat-recovery`, {
          headers: { 'x-seat-recovery-token': rej.body.recoveryToken }
        });
        if (check.status === 200) activeRecStatus++;
        else assert.strictEqual(check.status, 401);
      }
      assert.strictEqual(activeRecStatus, 1, `Expected 1 active recovery token among concurrent denials, got ${activeRecStatus}`);
    });

    // ------------------------------------------------------------------
    await t.test('4. Full Client-Tier Matrix (Portal WEB vs Starter vs Pro WEB_APP vs DESKTOP)', async () => {
      // Portal WEB rejected from ALL operational + desktop-only routes
      for (const [m, p] of [
        ['GET', '/vault/snapshot'],
        ['POST', '/vault/accounts'],
        ['GET', '/automation/snapshot'],
        ['GET', '/accounts'],
        ['POST', '/proxy/ticket'],
        ['POST', '/sessions/web-app/renew'],
        ['POST', '/telemetry/bet-logs'],
        ['GET', '/injectors/latest?appVersion=1.0.0'],
      ]) {
        const r = await fetch(`${api}${p}`, {
          method: m, headers: { Authorization: `Bearer ${aPortal}`, 'Content-Type': 'application/json' },
          ...(m === 'POST' ? { body: '{}' } : {})
        });
        assert.strictEqual(r.status, 403, `Portal WEB ${m} ${p} expected 403, got ${r.status}`);
      }

      // Starter WEB_APP blocked from CAP_WEB_ACCESS routes
      for (const p of ['/proxy/ticket', '/sessions/web-app/renew']) {
        const r = await fetch(`${api}${p}`, { method: 'POST', headers: { Authorization: `Bearer ${starterWebApp}` } });
        assert.strictEqual(r.status, 403, `Starter ${p} expected 403`);
        assert.strictEqual((await r.json()).error?.code, 'BE_PERM_ENTITLEMENT_EXCEEDED');
      }

      // Unpaid WEB_APP blocked from vault writes, proxy ticket, renew
      const unpaidVault = await fetch(`${api}/vault/accounts`, {
        method: 'POST', headers: { Authorization: `Bearer ${unpaidWebApp}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ platformDisplayName: 'SportyBet', accountUsername: '08099999999', accountPassword: 'pw' })
      });
      assert.strictEqual(unpaidVault.status, 403);
      assert.strictEqual((await unpaidVault.json()).error?.code, 'BE_PERM_LICENSE_EXPIRED');

      // Pro WEB_APP blocked from Desktop-only routes
      assert.strictEqual((await fetch(`${api}/injectors/latest?appVersion=1.0.0`, {
        headers: { Authorization: `Bearer ${aWebApp}` }
      })).status, 403);
      for (const dp of ['/sessions/renew', '/sessions/logout', '/authorization/resolve', '/reconciliation/sync']) {
        const dr = await fetch(`${api}${dp}`, {
          method: 'POST', headers: { Authorization: `Bearer ${aWebApp}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ version: 2, machineId: 'fake', signature: 'bad' })
        });
        assert.ok(dr.status === 400 || dr.status === 401 || dr.status === 403, `Desktop route ${dp} returned ${dr.status}`);
      }
    });

    // ------------------------------------------------------------------
    await t.test('5. Cloud Vault Hostile Tests: Cross-Tenant IDOR, Optimistic Concurrency Race, SQLi/XSS & Validation', async () => {
      // User A creates vault account with password + PIN
      const cr = await fetch(`${api}/vault/accounts`, {
        method: 'POST', headers: { Authorization: `Bearer ${aWebApp}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: `<script>alert(1)</script> ' OR 1=1--`,
          platformDisplayName: 'SportyBet',
          accountUsername: '08011112222',
          accountPassword: 'VaultSecretPassword#1',
          accountPin: '5678',
        })
      });
      assert.strictEqual(cr.status, 201);
      const createdA = await cr.json();
      const accAId = createdA.account.id;
      const revAfterCreate = createdA.vaultRevision;

      // Cross-tenant IDOR: User B tries PATCH & DELETE on User A's account
      assert.strictEqual((await fetch(`${api}/vault/accounts/${accAId}`, {
        method: 'PATCH', headers: { Authorization: `Bearer ${bWebApp}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: 'Hacked by B' })
      })).status, 404);
      assert.strictEqual((await fetch(`${api}/vault/accounts/${accAId}`, {
        method: 'DELETE', headers: { Authorization: `Bearer ${bWebApp}` }
      })).status, 404);

      // User B's snapshot NEVER contains User A's account
      const snapB = await (await fetch(`${api}/vault/snapshot`, { headers: { Authorization: `Bearer ${bWebApp}` } })).json();
      assert.strictEqual(snapB.accounts.length, 0);

      // Invalid UUID returns 400
      assert.strictEqual((await fetch(`${api}/vault/accounts/not-a-uuid`, {
        method: 'PATCH', headers: { Authorization: `Bearer ${aWebApp}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: 'x' })
      })).status, 400);

      // Concurrent optimistic-lock race: EXACTLY 1 wins, 1 gets 409 VAULT_REVISION_CONFLICT
      const [p1, p2] = await Promise.all([
        fetch(`${api}/vault/accounts/${accAId}`, {
          method: 'PATCH', headers: { Authorization: `Bearer ${aWebApp}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ label: 'Race Winner 1', expectedRevision: revAfterCreate })
        }),
        fetch(`${api}/vault/accounts/${accAId}`, {
          method: 'PATCH', headers: { Authorization: `Bearer ${aDesktop}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ label: 'Race Winner 2', expectedRevision: revAfterCreate })
        }),
      ]);
      const statuses = [p1.status, p2.status].sort();
      assert.deepStrictEqual(statuses, [200, 409], `Expected [200, 409] in optimistic lock race, got ${statuses}`);
    });

    // ------------------------------------------------------------------
    await t.test('6. Billing & Payment Hostile Tests: Client Amount Tamper, Evil ReturnUrl, Forged Webhook, Cross-Tenant', async () => {
      // Client amount override MUST be rejected (400)
      for (const ep of ['/billing/checkout', '/payments/checkout']) {
        const tam = await fetch(`${api}${ep}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${aPortal}`, 'Content-Type': 'application/json', 'Idempotency-Key': `idem_${crypto.randomUUID()}` },
          body: JSON.stringify({ planId: 'pro', billingInterval: 'monthly', amount: 1, amountMinor: 100 })
        });
        assert.strictEqual(tam.status, 400, `${ep} amount tamper expected 400, got ${tam.status}`);
      }

      // Spoofed accountId on /payments/checkout MUST be rejected (403)
      const spoof = await fetch(`${api}/payments/checkout`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${bWebApp}`, 'Content-Type': 'application/json', 'Idempotency-Key': `idem_${crypto.randomUUID()}` },
        body: JSON.stringify({ accountId: userA.accountId, planId: 'pro', billingInterval: 'monthly' })
      });
      assert.strictEqual(spoof.status, 403);

      // Evil returnUrl MUST be rejected (400)
      for (const badUrl of ['javascript:alert(1)', 'https://evil.attacker.example/cb']) {
        const r = await fetch(`${api}/billing/checkout`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${aPortal}`, 'Content-Type': 'application/json', 'Idempotency-Key': `idem_${crypto.randomUUID()}` },
          body: JSON.stringify({ planId: 'pro', billingInterval: 'monthly', returnUrl: badUrl })
        });
        assert.strictEqual(r.status, 400, `Evil returnUrl ${badUrl} expected 400, got ${r.status}`);
      }

      // Real Paystack & Flutterwave adapters reject forged/missing webhook signatures (stub intentionally accepts in test mode)
      const { initializePaymentAdapter } = await import('../src/adapters/payment/adapter.mjs');
      const { getProvider } = await import('../src/domain/payment/provider.mjs');
      const rawWebhook = Buffer.from(JSON.stringify({ event: 'charge.success', data: { reference: 'fake' } }));
      initializePaymentAdapter('paystack', { PAYSTACK_SECRET_KEY: 'sk_test_hostile_check_key_123' });
      assert.strictEqual(getProvider().verifyWebhookSignature(rawWebhook, 'deadbeef'), false);
      assert.strictEqual(getProvider().verifyWebhookSignature(rawWebhook, ''), false);
      const validPsSig = crypto.createHmac('sha512', 'sk_test_hostile_check_key_123').update(rawWebhook).digest('hex');
      assert.strictEqual(getProvider().verifyWebhookSignature(rawWebhook, validPsSig), true);

      initializePaymentAdapter('flutterwave', { FLW_SECRET_KEY: 'flw_sec_hostile', FLW_WEBHOOK_SECRET_HASH: 'flw_hash_hostile' });
      assert.strictEqual(getProvider().verifyWebhookSignature(rawWebhook, 'wrong-hash'), false);
      assert.strictEqual(getProvider().verifyWebhookSignature(rawWebhook, 'flw_hash_hostile'), true);
      // Restore stub for rest of test file
      initializePaymentAdapter('stub', {});

      // Cross-tenant checkout session lookup returns 404
      assert.strictEqual((await fetch(`${api}/billing/checkout/sessions/${crypto.randomUUID()}`, {
        headers: { Authorization: `Bearer ${bWebApp}` }
      })).status, 404);
    });

    // ------------------------------------------------------------------
    await t.test('7. Admin RBAC, Privilege Escalation & Persistent TOTP Replay Defense', async () => {
      // Operator tokens rejected on ALL admin endpoints
      for (const [m, p] of [
        ['GET', '/admin/overview'],
        ['GET', '/admin/payments/dead-letters'],
        ['POST', `/admin/accounts/${userA.accountId}/suspend`],
        ['POST', '/apps/admin/releases'],
        ['POST', '/updates/admin/releases'],
        ['POST', '/injectors/admin/releases'],
        ['POST', '/injectors/admin/revoke'],
        ['POST', '/platforms'],
      ]) {
        const r = await fetch(`${api}${p}`, {
          method: m, headers: { Authorization: `Bearer ${aDesktop}`, 'Content-Type': 'application/json' },
          ...(m === 'POST' ? { body: '{}' } : {})
        });
        assert.ok(r.status === 401 || r.status === 403, `Operator on admin ${m} ${p} returned ${r.status}`);
      }

      // SUPPORT admin allowed on /admin/overview, blocked from SUPER_ADMIN suspend
      assert.strictEqual((await fetch(`${api}/admin/overview`, {
        headers: { Authorization: `Bearer ${supportAdminTok}` }
      })).status, 200);
      assert.strictEqual((await fetch(`${api}/admin/accounts/${userA.accountId}/suspend`, {
        method: 'POST', headers: { Authorization: `Bearer ${supportAdminTok}`, 'Content-Type': 'application/json' }
      })).status, 403);

      // SUPER_ADMIN allowed on /admin/overview and /metrics
      assert.strictEqual((await fetch(`${api}/admin/overview`, {
        headers: { Authorization: `Bearer ${superAdminTok}` }
      })).status, 200);
      assert.strictEqual((await fetch(`${root}/metrics`, {
        headers: { Authorization: `Bearer ${superAdminTok}` }
      })).status, 200);

      // Verify persistent DB last_totp_step replay protection (even with fresh process / cache)
      const adminRow = (await pool.query(`SELECT last_totp_step FROM admin_users WHERE email = $1`, [superAdminEmail])).rows[0];
      assert.ok(adminRow.last_totp_step !== null, 'last_totp_step must be persisted in PostgreSQL');
      await assert.rejects(
        () => adminMod.adminLogin(superAdminEmail, pw, superCode),
        (err) => err && err.status === 401 && err.message === 'MFA_CODE_REPLAYED'
      );
    });

    // ------------------------------------------------------------------
    await t.test('8. Notifications, Support, Settings, Platforms, Prelude, Downloads & Telemetry Cross-Tenant', async () => {
      // Notifications invalid enum MUST return 400 (never 500!)
      const badNotif = await fetch(`${api}/notifications`, {
        method: 'POST', headers: { Authorization: `Bearer ${aWebApp}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ severity: 'info', category: 'system', title: 'BadCase', message: 'Should be 400' })
      });
      assert.strictEqual(badNotif.status, 400, 'Invalid notification enum must return 400, never 500');

      // Notifications CRUD + IDOR
      const nRes = await fetch(`${api}/notifications`, {
        method: 'POST', headers: { Authorization: `Bearer ${aWebApp}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ severity: 'INFO', category: 'SYSTEM', title: 'Test', message: 'Hello A' })
      });
      assert.strictEqual(nRes.status, 201);
      const nId = (await nRes.json()).id;
      const bNotifs = await (await fetch(`${api}/notifications`, { headers: { Authorization: `Bearer ${bWebApp}` } })).json();
      const bItems = Array.isArray(bNotifs) ? bNotifs : (bNotifs.notifications || bNotifs.items || []);
      assert.equal(bItems.some((x) => x.id === nId), false, 'User B must not see User A notification');

      // Support guest ticket validation
      assert.strictEqual((await fetch(`${api}/support/tickets`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'missing email' })
      })).status, 400);
      assert.strictEqual((await fetch(`${api}/support/tickets`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'guest@example.com', message: 'Need help' })
      })).status, 201);

      // Platforms, Settings, Prelude
      assert.strictEqual((await fetch(`${api}/platforms`, { headers: { Authorization: `Bearer ${aPortal}` } })).status, 200);
      assert.strictEqual((await fetch(`${api}/settings`, { headers: { Authorization: `Bearer ${aPortal}` } })).status, 200);
      assert.strictEqual((await fetch(`${api}/prelude`, { headers: { Authorization: `Bearer ${aDesktop}` } })).status, 200);

      // Downloads denied for unpaid user
      assert.strictEqual((await fetch(`${api}/downloads`, {
        method: 'POST', headers: { Authorization: `Bearer ${unpaidWebApp}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ app: 'handel-desktop', platform: 'windows' })
      })).status, 403);

      // Telemetry hostile validation & cross-tenant isolation
      assert.strictEqual((await fetch(`${api}/telemetry/bet-logs`, {
        method: 'POST', headers: { Authorization: `Bearer ${aWebApp}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ slot: 'a1', src: 'm', res: 'ok', mode: 'illegal_mode' })
      })).status, 400);
      assert.strictEqual((await fetch(`${api}/telemetry/client-logs`, {
        method: 'POST', headers: { Authorization: `Bearer ${aWebApp}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ entries: [] })
      })).status, 400);
      assert.strictEqual((await fetch(`${api}/telemetry/client-logs`, {
        method: 'POST', headers: { Authorization: `Bearer ${aWebApp}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ entries: Array.from({ length: 51 }, () => ({ level: 'INFO', component: 'x', operation: 'y', event: 'z' })) })
      })).status, 400);
    });

    // ------------------------------------------------------------------
    await t.test('9. CORS, WebSocket Hostile Attacks, Connection Cap & Ticket Tampering', async () => {
      // Disallowed HTTP origin
      const evilCors = await fetch(`${root}/health`, { headers: { Origin: 'https://evil.attacker.example' } });
      assert.strictEqual(evilCors.status, 403);

      // Disallowed WS origin
      const evilWs = await wsWaitClose(`${wsUrl}?token=${aWebApp}`, { headers: { Origin: 'https://evil.attacker.example' } });
      assert.strictEqual(evilWs.code, 403);

      // Invalid / expired / revoked WS tokens closed 1008
      for (const badTok of ['', 'not-a-uuid', aExpired, aRevoked]) {
        const res = await wsWaitClose(`${wsUrl}?token=${encodeURIComponent(badTok)}`);
        assert.strictEqual(res.code, 1008, `Bad WS token "${badTok}" expected 1008, got ${res.code}`);
      }

      // Per-account WS cap (MAX_WS_PER_ACCOUNT = 3)
      const s1 = await wsOpen(`${wsUrl}?token=${aWebApp}`);
      const s2 = await wsOpen(`${wsUrl}?token=${aDesktop}`);
      const s3 = await wsOpen(`${wsUrl}?token=${aPortal}`);
      await new Promise((r) => setTimeout(r, 80));
      const s4 = await wsWaitClose(`${wsUrl}?token=${aWebApp}`);
      assert.strictEqual(s4.code, 1008, '4th WS socket over cap must close with 1008');

      // Malformed JSON ignored; server stays responsive to PING
      s1.send('{not-json');
      const pongPromise = waitForEvent(s1, (m) => m.type === 'PONG');
      s1.send(JSON.stringify({ type: 'PING' }));
      await pongPromise;

      // Cross-tenant WS isolation: User B never sees User A's broadcast
      const bWs = await wsOpen(`${wsUrl}?token=${bWebApp}`);
      await waitForEvent(bWs, (m) => m.eventType === 'app:state');
      let bSawLeak = false;
      bWs.on('message', (raw) => { if (raw.toString().includes('vault:updated')) bSawLeak = true; });
      const aSaw = waitForEvent(s1, (m) => m.eventType === 'vault:updated');
      wsMod.broadcast('vault:updated', { vaultRevision: 99, action: 'TEST', accountId: 'secret-a' }, userA.accountId, { targetSessionTypes: ['DESKTOP', 'WEB_APP', 'ANDROID'] });
      await aSaw;
      await new Promise((r) => setTimeout(r, 120));
      assert.strictEqual(bSawLeak, false, 'User B MUST NOT receive User A WS events');

      // Oversized payload (>64KB) terminates offending socket without crashing server
      const bigClosed = new Promise((r) => s2.once('close', (code) => r(code)));
      s2.send('A'.repeat(70 * 1024));
      assert.strictEqual(await bigClosed, 1009, 'Oversized WS frame must close with 1009');

      // Wisp ticket tamper test: flip payload st from WEB to WEB_APP
      const forgedTicket = (() => {
        const { ticket } = ticketMod.mintWispTicket({ accountId: userA.accountId, sessionId: aPortal, sessionType: 'WEB' });
        const [p, sig] = ticket.split('.');
        const claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
        claims.st = 'WEB_APP';
        return `${Buffer.from(JSON.stringify(claims)).toString('base64url')}.${sig}`;
      })();
      assert.strictEqual(ticketMod.verifyWispTicket(forgedTicket).valid, false);

      for (const s of [s1, s3, bWs]) try { s.close(); } catch {}
    });

    // ------------------------------------------------------------------
    await t.test('10. /me Password Change, Pending Deletion Block & Explicit Cancellation', async () => {
      const userDel = await seedUser('del_lifecycle', 'pro', 1);
      const delPortal = await createSession(userDel.accountId, 'WEB');

      // Wrong password rejected
      assert.strictEqual((await fetch(`${api}/me/password`, {
        method: 'POST', headers: { Authorization: `Bearer ${delPortal}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: 'WRONG', newPassword: 'NewStrongPassword123!' })
      })).status, 403);

      // Schedule deletion
      const del = await fetch(`${api}/me`, {
        method: 'DELETE', headers: { Authorization: `Bearer ${delPortal}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: pw })
      });
      assert.strictEqual(del.status, 200);

      // Login blocked with 403 ACCOUNT_PENDING_DELETION
      const blocked = await fetch(`${api}/auth/init`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: userDel.email, password: pw, clientType: 'WEB' })
      });
      assert.strictEqual(blocked.status, 403);
      assert.strictEqual((await blocked.json()).error?.code, 'ACCOUNT_PENDING_DELETION');

      // Cancel deletion restores access
      const cancel = await fetch(`${api}/me/cancel-deletion`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: userDel.email, password: pw })
      });
      assert.strictEqual(cancel.status, 200);
      const restored = await fetch(`${api}/auth/init`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: userDel.email, password: pw, clientType: 'WEB' })
      });
      assert.strictEqual(restored.status, 200);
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
