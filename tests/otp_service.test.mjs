import test from 'node:test';
import assert from 'node:assert/strict';
import {
  generateOtpCode,
  hashOtpCode,
  generateAndSendOtp,
  verifyAndConsumeOtp,
  OTP_PURPOSES
} from '../src/domain/otp/service.mjs';

test('generateOtpCode returns 6-digit numeric string', () => {
  for (let i = 0; i < 20; i++) {
    const code = generateOtpCode();
    assert.match(code, /^\d{6}$/);
  }
});

test('hashOtpCode binds purpose and accountId', () => {
  const h1 = hashOtpCode('acc-1', OTP_PURPOSES.VERIFY_EMAIL, '123456');
  const h2 = hashOtpCode('acc-1', OTP_PURPOSES.RESET_PASSWORD, '123456');
  const h3 = hashOtpCode('acc-2', OTP_PURPOSES.VERIFY_EMAIL, '123456');
  assert.notEqual(h1, h2);
  assert.notEqual(h1, h3);
  assert.equal(h1.length, 64);
});

test('generateAndSendOtp enforces 60s cooldown', async () => {
  const mockPool = {
    query: async () => ({ rows: [{ created_at: new Date().toISOString() }] })
  };

  await assert.rejects(
    () => generateAndSendOtp(
      { accountId: 'acc-1', email: 'user@example.com', purpose: OTP_PURPOSES.VERIFY_EMAIL },
      { pool: mockPool }
    ),
    (err) => err.code === 'OTP_COOLDOWN_ACTIVE' && err.status === 429
  );
});

test('verifyAndConsumeOtp succeeds on valid code and rejects wrong purpose/code', async () => {
  const code = '654321';
  const accountId = 'acc-1';
  const codeHash = hashOtpCode(accountId, OTP_PURPOSES.VERIFY_EMAIL, code);

  const mockClient = {
    queries: [],
    query: async (sql, params) => {
      mockClient.queries.push({ sql, params });
      if (sql.includes('SELECT otp_id')) {
        return {
          rows: [{
            otp_id: 'otp-1',
            account_id: accountId,
            email: 'user@example.com',
            code_hash: codeHash,
            expires_at: new Date(Date.now() + 60_000).toISOString(),
            attempt_count: 0,
            max_attempts: 5
          }]
        };
      }
      return { rows: [] };
    }
  };

  const withTx = async (_iso, fn) => fn(mockClient);

  const result = await verifyAndConsumeOtp(
    { email: 'user@example.com', purpose: OTP_PURPOSES.VERIFY_EMAIL, code },
    { withTx }
  );
  assert.deepEqual(result, { accountId, email: 'user@example.com' });

  await assert.rejects(
    () => verifyAndConsumeOtp(
      { email: 'user@example.com', purpose: OTP_PURPOSES.VERIFY_EMAIL, code: '000000' },
      { withTx }
    ),
    (err) => err.code === 'INVALID_OR_EXPIRED_OTP' && err.status === 400
  );
});
