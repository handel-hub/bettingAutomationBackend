// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FlutterwaveAdapter } from '../src/adapters/payment/flutterwave-adapter.mjs';

test('FlutterwaveAdapter: sanitizes HTML edge firewall error responses', async () => {
  const adapter = new FlutterwaveAdapter({ secretKey: 'test_key', baseUrl: 'http://127.0.0.1:9999' });

  // Mock global fetch to return a Cloudflare 403 HTML challenge
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    return new Response(
      `<!DOCTYPE html><html><head><title>Attention Required! | Cloudflare</title></head><body>Cloudflare Ray ID: <strong>a5754eebdffec3f7</strong></body></html>`,
      {
        status: 403,
        statusText: 'Forbidden',
        headers: {
          'Content-Type': 'text/html; charset=UTF-8',
          'cf-ray': 'a5754eebdffec3f7-LOS'
        }
      }
    );
  };

  try {
    await assert.rejects(
      async () => {
        await adapter.createCheckoutSession(
          '00000000-0000-0000-0000-000000000001',
          'pro',
          'http://127.0.0.1:3001/api/v1/billing/complete',
          'monthly'
        );
      },
      (err) => {
        assert.ok(err instanceof Error);
        assert.ok(!err.message.includes('<!DOCTYPE'), 'Error must not leak raw HTML doctype');
        assert.ok(!err.message.includes('<html>'), 'Error must not leak HTML tags');
        assert.ok(err.message.includes('Attention Required! | Cloudflare'), 'Error must capture the page title');
        assert.ok(err.message.includes('Ray ID: a5754eebdffec3f7'), 'Error must extract the Cloudflare Ray ID');
        return true;
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('FlutterwaveAdapter: preserves validated redirect_url origin verbatim (commit ebe6205)', async () => {
  const adapter = new FlutterwaveAdapter({ secretKey: 'test_key', baseUrl: 'http://127.0.0.1:9999' });

  let interceptedPayload = null;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    interceptedPayload = JSON.parse(options.body);
    return new Response(
      JSON.stringify({
        status: 'success',
        message: 'Hosted Link',
        data: { link: 'https://checkout.flutterwave.com/v3/hosted/pay/test123' }
      }),
      {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      }
    );
  };

  try {
    const hostedUrl = await adapter.createCheckoutSession(
      '00000000-0000-0000-0000-000000000001',
      'pro',
      'http://127.0.0.1:3001/api/v1/billing/complete',
      'monthly'
    );

    assert.ok(interceptedPayload, 'Outbound fetch must be called');
    assert.strictEqual(
      interceptedPayload.redirect_url,
      'http://127.0.0.1:3001/api/v1/billing/complete',
      'Validated redirect_url origin must be preserved verbatim (origin validation is enforced by return-url.mjs)'
    );
    assert.ok(hostedUrl.includes('test123'), 'Returns the hosted checkout link');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('FlutterwaveAdapter: preserves legitimate public HTTPS domains in redirect_url', async () => {
  const adapter = new FlutterwaveAdapter({ secretKey: 'test_key', baseUrl: 'http://127.0.0.1:9999' });

  let interceptedPayload = null;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    interceptedPayload = JSON.parse(options.body);
    return new Response(
      JSON.stringify({
        status: 'success',
        message: 'Hosted Link',
        data: { link: 'https://checkout.flutterwave.com/v3/hosted/pay/test456' }
      }),
      {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      }
    );
  };

  try {
    await adapter.createCheckoutSession(
      '00000000-0000-0000-0000-000000000001',
      'pro',
      'https://api.bettingautomation.io/api/v1/billing/complete',
      'monthly'
    );

    assert.ok(interceptedPayload, 'Outbound fetch must be called');
    assert.strictEqual(
      interceptedPayload.redirect_url,
      'https://api.bettingautomation.io/api/v1/billing/complete',
      'Public HTTPS domains must remain untouched'
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
