// @ts-check
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import { sign } from '../src/crypto/ed25519.mjs';
import { httpServer } from '../src/server.mjs';
import { getPool, closePool } from '../src/persistence/connection.mjs';

const PORT = process.env.PORT || 3001;
const BASE_URL = `http://localhost:${PORT}`;

before(async () => {
  if (!httpServer.listening) {
    await new Promise((resolve) => {
      httpServer.listen(PORT, () => resolve(null));
    });
  }
  const pool = getPool();
  await pool.query("DELETE FROM machines WHERE descriptor->>'hostname' = 'test-node-automated'");
  await pool.query(
    "UPDATE accounts SET email_verified_at = COALESCE(email_verified_at, now()) WHERE email = 'tester@bettingautomation.com'"
  );
  // Ensure tester has generous machine limit for this integration test
  await pool.query(
    `UPDATE licenses
     SET status = 'VALID',
         expires_at = now() + interval '30 days',
         limits = jsonb_set(COALESCE(limits, '{}'::jsonb), '{max_machines}', '50')
     WHERE license_id = (
       SELECT license_id FROM licenses
       WHERE account_id = (SELECT account_id FROM accounts WHERE email = 'tester@bettingautomation.com' LIMIT 1)
       ORDER BY (status = 'VALID') DESC, issued_at DESC
       LIMIT 1
     )`
  );
});

test('End-to-End Integration Flow: Auth -> Machine Registration -> Full Auth -> Paystack Checkout', async (t) => {
  // 1. Initial Login (No machineId -> WEB session)
  const loginRes = await fetch(`${BASE_URL}/api/v1/auth/init`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'tester@bettingautomation.com',
      password: 'Password123!'
    })
  });
  assert.strictEqual(loginRes.status, 200, 'Auth init should return 200');
  const loginEnvelope = await loginRes.json();
  assert.strictEqual(loginEnvelope.payload.status, 'AUTHENTICATED', 'Web login should yield AUTHENTICATED status');
  assert.strictEqual(loginEnvelope.payload.sessionType, 'WEB', 'Login without machineId should yield WEB session');
  const partialSessionId = loginEnvelope.payload.sessionId;
  assert.ok(partialSessionId, 'Session ID must exist');

  // 2. Generate Client Ed25519 Key and Self-Sign Installation ID
  const clientKeyPair = crypto.generateKeyPairSync('ed25519');
  const spki = clientKeyPair.publicKey.export({ type: 'spki', format: 'der' });
  const clientPubHex = spki.subarray(spki.length - 32).toString('hex');
  const installationId = crypto.randomUUID();
  const selfSig = sign(clientKeyPair.privateKey, Buffer.from(installationId, 'utf8'));

  // 3. Register Machine under the PARTIAL Session
  const regRes = await fetch(`${BASE_URL}/api/v1/machines/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      installationId,
      publicKeyHex: clientPubHex,
      descriptor: { os: 'Windows_NT', arch: 'x64', hostname: 'test-node-automated' },
      selfSignature: selfSig,
      sessionId: partialSessionId
    })
  });
  assert.strictEqual(regRes.status, 200, 'Machine registration should succeed');
  const regData = await regRes.json();
  assert.ok(regData.machineId, 'Machine ID must be returned on registration');
  const machineId = regData.machineId;

  // 4. Authenticate again with the registered machineId -> Full AUTHENTICATED Session
  const fullAuthRes = await fetch(`${BASE_URL}/api/v1/auth/init`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'tester@bettingautomation.com',
      password: 'Password123!',
      machineId
    })
  });
  assert.strictEqual(fullAuthRes.status, 200, 'Full auth init should return 200');
  const fullAuthEnvelope = await fullAuthRes.json();
  assert.strictEqual(fullAuthEnvelope.payload.status, 'AUTHENTICATED', 'Registered machine auth must yield AUTHENTICATED status');
  assert.ok(fullAuthEnvelope.signatures['1'], 'Response must be signed with Backend Key version 1');

  // 5. Payment Checkout Flow with Paystack
  const checkoutRes = await fetch(`${BASE_URL}/api/v1/payments/checkout`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${fullAuthEnvelope.payload.sessionId}`,
      'Idempotency-Key': `chk-integ-${Date.now()}`
    },
    body: JSON.stringify({
      accountId: fullAuthEnvelope.payload.accountId,
      planId: 'PRO',
      returnUrl: `http://localhost:${PORT}/callback`
    })
  });
  assert.strictEqual(checkoutRes.status, 200, 'Paystack checkout should return 200');
  const checkoutData = await checkoutRes.json();
  assert.ok(
    checkoutData.checkoutUrl.startsWith('https://checkout.paystack.com/') ||
    checkoutData.checkoutUrl.includes('flutterwave.com') ||
    ((process.env.PAYMENT_PROVIDER === 'stub' || process.env.ALLOW_TEST_PAYMENT_STUB === 'true') &&
      checkoutData.checkoutUrl.startsWith('https://checkout.provider.com/')),
    'Must return a valid payment checkout URL'
  );
});

after(async () => {
  if (httpServer.listening) {
    if (typeof httpServer.closeAllConnections === 'function') {
      httpServer.closeAllConnections();
    }
    await new Promise((resolve) => httpServer.close(resolve));
  }
  await closePool();
});

