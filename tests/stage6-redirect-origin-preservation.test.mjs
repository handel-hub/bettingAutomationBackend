// stage6-redirect-origin-preservation.test.mjs - Backend Stage 6 tests:
// Ensures Flutterwave redirect_url preserves validated 127.0.0.1, localhost, and production HTTPS origins
// without rewriting 127.0.0.1 -> localhost, while rejecting untrusted or insecure returnUrl origins.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { validateCheckoutReturnUrl } from '../src/domain/payment/return-url.mjs';
import { FlutterwaveAdapter } from '../src/adapters/payment/flutterwave-adapter.mjs';

test('Stage 6 Backend: validateCheckoutReturnUrl enforces origin policy across dev/test and production', () => {
  const prevEnv = process.env.NODE_ENV;
  const prevSiteUrl = process.env.SITE_URL;
  const prevCors = process.env.CORS_ORIGIN;

  try {
    process.env.NODE_ENV = 'development';
    process.env.SITE_URL = 'http://127.0.0.1:3000';
    process.env.CORS_ORIGIN = 'http://localhost:3000';

    // 1. 127.0.0.1 preserved verbatim
    const ipRes = validateCheckoutReturnUrl('http://127.0.0.1:3000/checkout/success');
    assert.strictEqual(ipRes.ok, true);
    assert.strictEqual(ipRes.origin, 'http://127.0.0.1:3000');
    assert.strictEqual(ipRes.url, 'http://127.0.0.1:3000/checkout/success');

    // 2. localhost preserved verbatim
    const lhRes = validateCheckoutReturnUrl('http://localhost:3000/checkout/success');
    assert.strictEqual(lhRes.ok, true);
    assert.strictEqual(lhRes.origin, 'http://localhost:3000');
    assert.strictEqual(lhRes.url, 'http://localhost:3000/checkout/success');

    // 3. Untrusted external origin rejected
    const evilRes = validateCheckoutReturnUrl('https://evil.attacker.example/checkout/success');
    assert.strictEqual(evilRes.ok, false);

    // 4. Production enforces HTTPS + non-loopback + configured origin
    process.env.NODE_ENV = 'production';
    process.env.SITE_URL = 'https://app.handel.example';
    process.env.CORS_ORIGIN = 'https://app.handel.example';

    const prodOk = validateCheckoutReturnUrl('https://app.handel.example/checkout/success');
    assert.strictEqual(prodOk.ok, true);
    assert.strictEqual(prodOk.origin, 'https://app.handel.example');

    assert.strictEqual(validateCheckoutReturnUrl('http://app.handel.example/checkout/success').ok, false);
    assert.strictEqual(validateCheckoutReturnUrl('https://127.0.0.1:3000/checkout/success').ok, false);
    assert.strictEqual(validateCheckoutReturnUrl('https://localhost:3000/checkout/success').ok, false);
    assert.strictEqual(validateCheckoutReturnUrl('https://evil.attacker.example/checkout/success').ok, false);
  } finally {
    process.env.NODE_ENV = prevEnv;
    if (prevSiteUrl === undefined) delete process.env.SITE_URL;
    else process.env.SITE_URL = prevSiteUrl;
    if (prevCors === undefined) delete process.env.CORS_ORIGIN;
    else process.env.CORS_ORIGIN = prevCors;
  }
});

test('Stage 6 Backend: FlutterwaveAdapter preserves 127.0.0.1, localhost, and production HTTPS redirect_url without rewriting', async () => {
  const prevNodeEnv = process.env.NODE_ENV;
  const prevFetch = globalThis.fetch;
  const capturedPayloads = [];

  process.env.NODE_ENV = 'development';
  globalThis.fetch = async (_url, opts) => {
    capturedPayloads.push(JSON.parse(opts.body));
    return new Response(
      JSON.stringify({ status: 'success', data: { link: 'https://checkout.flutterwave.com/pay/test-123' } }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  };

  try {
    const adapter = new FlutterwaveAdapter({
      secretKey: 'FLWSECK_TEST-11112222333344445555-X',
      publicKey: 'FLWPUBK_TEST-key',
      baseUrl: 'https://api.flutterwave.com/v3',
    });

    const origins = [
      'http://127.0.0.1:3000/checkout/success',
      'http://localhost:3000/checkout/success',
      'https://app.handel.example/checkout/success',
    ];

    for (const returnUrl of origins) {
      const ref = `hdl_${Date.now()}`;
      const link = await adapter.createCheckoutSession(
        crypto.randomUUID(),
        'pro',
        returnUrl,
        'monthly',
        { amountMinor: 350000, customerEmail: 'buyer@handel.test', reference: ref }
      );
      assert.strictEqual(link, `https://checkout.flutterwave.com/pay/test-123?tx_ref=${ref}`);
    }

    assert.strictEqual(capturedPayloads[0].redirect_url, 'http://127.0.0.1:3000/checkout/success');
    assert.strictEqual(capturedPayloads[1].redirect_url, 'http://localhost:3000/checkout/success');
    assert.strictEqual(capturedPayloads[2].redirect_url, 'https://app.handel.example/checkout/success');
  } finally {
    globalThis.fetch = prevFetch;
    process.env.NODE_ENV = prevNodeEnv;
  }
});
