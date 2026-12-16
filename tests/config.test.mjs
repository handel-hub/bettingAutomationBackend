// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config/index.mjs';
import { configSchema } from '../src/config/schema.mjs';
import { initializePaymentAdapter } from '../src/adapters/payment/adapter.mjs';
import { FlutterwaveAdapter } from '../src/adapters/payment/flutterwave-adapter.mjs';

const BASE_DB = 'postgres://user:pass@localhost:5432/db';
const VALID_KMS = 'a_very_secure_non_default_kms_secret_over_32_chars';
const VALID_OTP = 'a_very_secure_non_default_otp_hmac_secret_over_32_chars';
const VALID_PROD_URLS = {
    SITE_URL: 'https://app.handel.test',
    CORS_ALLOWED_ORIGINS: 'https://app.handel.test',
    OTP_HMAC_SECRET: VALID_OTP
};

test('Config schema validates required fields', () => {
    const originalEnv = { ...process.env };
    
    try {
        process.env.NODE_ENV = 'test';
        process.env.DATABASE_URL = BASE_DB;
        process.env.KEYGEN_API_KEY = 'test_key';
        process.env.PAYMENT_WEBHOOK_SECRET = 'whsec_test';
        
        const config = loadConfig();
        assert.strictEqual(config.NODE_ENV, 'test');
        assert.strictEqual(config.DATABASE_URL, BASE_DB);
    } finally {
        process.env = originalEnv;
    }
});

test('Payment config validation enforces explicit non-placeholder secrets and key separation', async (t) => {
    await t.test('Development + Paystack + missing secret fails', () => {
        const res = configSchema.safeParse({
            NODE_ENV: 'development',
            DATABASE_URL: BASE_DB,
            PAYMENT_PROVIDER: 'paystack'
        });
        assert.strictEqual(res.success, false);
    });

    await t.test('Development + Flutterwave + missing secret fails', () => {
        const res = configSchema.safeParse({
            NODE_ENV: 'development',
            DATABASE_URL: BASE_DB,
            PAYMENT_PROVIDER: 'flutterwave',
            FLW_SECRET_KEY: 'FLWSECK_TEST_valid_non_mock_key'
        });
        assert.strictEqual(res.success, false);
    });

    await t.test('Production + real provider + missing secret fails', () => {
        const ps = configSchema.safeParse({
            NODE_ENV: 'production',
            DATABASE_URL: BASE_DB,
            KMS_PROVIDER: 'local',
            KMS_LOCAL_SECRET: VALID_KMS,
            PAYMENT_PROVIDER: 'paystack'
        });
        assert.strictEqual(ps.success, false);

        const flw = configSchema.safeParse({
            NODE_ENV: 'production',
            DATABASE_URL: BASE_DB,
            KMS_PROVIDER: 'local',
            KMS_LOCAL_SECRET: VALID_KMS,
            PAYMENT_PROVIDER: 'flutterwave',
            FLW_SECRET_KEY: 'FLWSECK_LIVE_valid_key'
        });
        assert.strictEqual(flw.success, false);
    });

    await t.test('Test + explicitly enabled stub passes; stub outside test+flag fails', () => {
        const ok = configSchema.safeParse({
            NODE_ENV: 'test',
            DATABASE_URL: BASE_DB,
            PAYMENT_PROVIDER: 'stub',
            ALLOW_TEST_PAYMENT_STUB: 'true'
        });
        assert.strictEqual(ok.success, true);

        const devStub = configSchema.safeParse({
            NODE_ENV: 'development',
            DATABASE_URL: BASE_DB,
            PAYMENT_PROVIDER: 'stub',
            ALLOW_TEST_PAYMENT_STUB: 'true'
        });
        assert.strictEqual(devStub.success, false);
    });

    await t.test('Real provider + known default placeholder fails', () => {
        const resPaystack = configSchema.safeParse({
            NODE_ENV: 'development',
            DATABASE_URL: BASE_DB,
            PAYMENT_PROVIDER: 'paystack',
            PAYSTACK_SECRET_KEY: 'sk_test_valid_key_123',
            PAYMENT_WEBHOOK_SECRET: 'default_webhook_secret'
        });
        assert.strictEqual(resPaystack.success, false);

        const resFlw = configSchema.safeParse({
            NODE_ENV: 'production',
            DATABASE_URL: BASE_DB,
            KMS_PROVIDER: 'local',
            KMS_LOCAL_SECRET: VALID_KMS,
            PAYMENT_PROVIDER: 'flutterwave',
            FLW_SECRET_KEY: 'FLWSECK_LIVE_valid_key',
            FLW_WEBHOOK_SECRET_HASH: 'changeme'
        });
        assert.strictEqual(resFlw.success, false);
    });

    await t.test('Valid real-provider configuration passes', () => {
        const ps = configSchema.safeParse({
            NODE_ENV: 'production',
            DATABASE_URL: BASE_DB,
            KMS_PROVIDER: 'local',
            KMS_LOCAL_SECRET: VALID_KMS,
            ...VALID_PROD_URLS,
            PAYMENT_PROVIDER: 'paystack',
            PAYSTACK_SECRET_KEY: 'sk_live_actual_secret_key'
        });
        assert.strictEqual(ps.success, true);

        const flw = configSchema.safeParse({
            NODE_ENV: 'development',
            DATABASE_URL: BASE_DB,
            PAYMENT_PROVIDER: 'flutterwave',
            FLW_SECRET_KEY: 'FLWSECK_TEST_actual_secret_key',
            FLW_WEBHOOK_SECRET_HASH: 'flw_webhook_hash_distinct_value',
            FLW_ENCRYPTION_KEY: 'flw_encryption_key_distinct_value'
        });
        assert.strictEqual(flw.success, true);
    });

    await t.test('FLW_ENCRYPTION_KEY and FLW_WEBHOOK_SECRET_HASH are strictly separated', () => {
        // Having FLW_ENCRYPTION_KEY alone must NOT satisfy webhook hash validation
        const encOnly = configSchema.safeParse({
            NODE_ENV: 'development',
            DATABASE_URL: BASE_DB,
            PAYMENT_PROVIDER: 'flutterwave',
            FLW_SECRET_KEY: 'FLWSECK_TEST_actual_secret_key',
            FLW_ENCRYPTION_KEY: 'flw_encryption_key_only'
        });
        assert.strictEqual(encOnly.success, false);

        // Adapter must never reinterpret FLW_SECRET_HASH as encryptionKey
        const flwAdapter = initializePaymentAdapter('flutterwave', {
            FLW_SECRET_KEY: 'FLWSECK_TEST_actual_secret_key',
            FLW_SECRET_HASH: 'legacy_webhook_hash_only'
        });
        assert.ok(flwAdapter instanceof FlutterwaveAdapter);
        assert.strictEqual(flwAdapter.encryptionKey, '');
        assert.strictEqual(flwAdapter.webhookSecretHash, 'legacy_webhook_hash_only');

        // Placeholder webhook hash must never pass signature verification outside stub mode
        const unsafeAdapter = new FlutterwaveAdapter({
            secretKey: 'FLWSECK_LIVE_key',
            FLW_WEBHOOK_SECRET_HASH: 'default_webhook_secret'
        });
        assert.strictEqual(unsafeAdapter.verifyWebhookSignature('{}', 'default_webhook_secret'), false);
    });

    await t.test('Legacy non-placeholder webhook aliases remain supported for webhook verification', () => {
        const legacy = configSchema.safeParse({
            NODE_ENV: 'production',
            DATABASE_URL: BASE_DB,
            KMS_PROVIDER: 'local',
            KMS_LOCAL_SECRET: VALID_KMS,
            ...VALID_PROD_URLS,
            PAYMENT_PROVIDER: 'flutterwave',
            FLW_SECRET_KEY: 'FLWSECK_LIVE_actual_key',
            WEBHOOK_SECRET_HASH: 'legacy_explicit_webhook_secret'
        });
        assert.strictEqual(legacy.success, true);
    });

    await t.test('FLW_BASE_URL optional validation, config preservation, and adapter fallback', () => {
        const withUrl = configSchema.safeParse({
            NODE_ENV: 'development',
            DATABASE_URL: BASE_DB,
            PAYMENT_PROVIDER: 'flutterwave',
            FLW_SECRET_KEY: 'FLWSECK_TEST_actual_key',
            FLW_WEBHOOK_SECRET_HASH: 'flw_webhook_hash_distinct_value',
            FLW_BASE_URL: 'http://127.0.0.1:4100/v3'
        });
        assert.strictEqual(withUrl.success, true);
        assert.strictEqual(withUrl.data.FLW_BASE_URL, 'http://127.0.0.1:4100/v3');

        const badUrl = configSchema.safeParse({
            NODE_ENV: 'development',
            DATABASE_URL: BASE_DB,
            PAYMENT_PROVIDER: 'flutterwave',
            FLW_SECRET_KEY: 'FLWSECK_TEST_actual_key',
            FLW_WEBHOOK_SECRET_HASH: 'flw_webhook_hash_distinct_value',
            FLW_BASE_URL: 'not-a-valid-url'
        });
        assert.strictEqual(badUrl.success, false);

        const configuredAdapter = initializePaymentAdapter('flutterwave', {
            FLW_SECRET_KEY: 'FLWSECK_TEST_actual_key',
            FLW_WEBHOOK_SECRET_HASH: 'flw_webhook_hash_distinct_value',
            FLW_BASE_URL: 'http://127.0.0.1:4100/v3/'
        });
        assert.strictEqual(configuredAdapter.baseUrl, 'http://127.0.0.1:4100/v3');

        const defaultAdapter = initializePaymentAdapter('flutterwave', {
            FLW_SECRET_KEY: 'FLWSECK_TEST_actual_key',
            FLW_WEBHOOK_SECRET_HASH: 'flw_webhook_hash_distinct_value'
        });
        assert.strictEqual(defaultAdapter.baseUrl, 'https://api.flutterwave.com/v3');
    });
});
