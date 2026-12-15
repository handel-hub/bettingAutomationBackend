// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import { initializePaymentAdapter, verifyPaystackTransaction } from '../src/adapters/payment/adapter.mjs';

test('Paystack verifyTransaction HTTP serialization & contract tests', async (t) => {
  const secretKey = 'sk_test_paystack_unit_key_12345';

  await t.test('sends exact GET /transaction/verify/{reference} with Bearer auth and normalizes success', async () => {
    const originalFetch = globalThis.fetch;
    let capturedUrl = null;
    let capturedOptions = null;

    globalThis.fetch = async (url, options) => {
      capturedUrl = String(url);
      capturedOptions = options;
      return new Response(
        JSON.stringify({
          status: true,
          message: 'Verification successful',
          data: {
            id: 987654321,
            domain: 'test',
            status: 'Success',
            reference: 'hdl_ref_abc_123',
            amount: 1000000,
            currency: 'NGN',
            channel: 'card',
            metadata: { account_id: '00000000-0000-0000-0000-000000000001', plan_id: 'pro' }
          }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    try {
      const adapter = initializePaymentAdapter('paystack', { PAYSTACK_SECRET_KEY: secretKey });
      const res = await adapter.verifyTransaction('hdl_ref_abc_123');

      assert.strictEqual(capturedUrl, 'https://api.paystack.co/transaction/verify/hdl_ref_abc_123');
      assert.ok(!capturedUrl.includes('[object Object]'));
      assert.strictEqual(capturedOptions.method, 'GET');
      assert.strictEqual(capturedOptions.headers.Authorization, `Bearer ${secretKey}`);
      assert.ok(capturedOptions.signal, 'Must attach AbortSignal timeout');

      assert.strictEqual(res.status, true);
      assert.strictEqual(res.data.status, 'success');
      assert.strictEqual(res.data.amount, 1000000);
      assert.strictEqual(res.data.currency, 'NGN');
      assert.strictEqual(res.data.reference, 'hdl_ref_abc_123');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  await t.test('safely URL-encodes special characters in reference', async () => {
    const originalFetch = globalThis.fetch;
    let capturedUrl = null;

    globalThis.fetch = async (url) => {
      capturedUrl = String(url);
      return new Response(
        JSON.stringify({ status: true, message: 'OK', data: { id: 1, status: 'success', reference: 'ref with/chars?x=1' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    try {
      await verifyPaystackTransaction('ref with/chars?x=1', { secretKey });
      assert.strictEqual(
        capturedUrl,
        'https://api.paystack.co/transaction/verify/ref%20with%2Fchars%3Fx%3D1'
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  await t.test('rejects object or empty references before any HTTP call (prevents [object Object])', async () => {
    const originalFetch = globalThis.fetch;
    let fetchCalled = false;
    globalThis.fetch = async () => {
      fetchCalled = true;
      throw new Error('fetch should not be called');
    };

    try {
      for (const badRef of [{ reference: 'abc' }, null, undefined, '', '   ', '[object Object]', NaN]) {
        await assert.rejects(
          // @ts-ignore
          () => verifyPaystackTransaction(badRef, { secretKey }),
          /Paystack verification failed/
        );
      }
      assert.strictEqual(fetchCalled, false, 'Must fail before calling fetch');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  await t.test('does not misclassify pending or failed responses as successful', async () => {
    const originalFetch = globalThis.fetch;
    const isRouteSuccess = (tx) => Boolean(
      tx &&
      (tx.status === 'success' || tx.status === true) &&
      (!tx.data || tx.data.status === 'successful' || tx.data.status === 'success' || !tx.data.status)
    );

    try {
      for (const txStatus of ['pending', 'ongoing', 'failed', 'abandoned', 'reversed']) {
        globalThis.fetch = async () => new Response(
          JSON.stringify({
            status: true,
            message: 'Verification retrieved',
            data: { id: 42, status: txStatus, reference: 'ref_non_success', amount: 1000000, currency: 'NGN' }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );

        const res = await verifyPaystackTransaction('ref_non_success', { secretKey });
        assert.strictEqual(res.data.status, txStatus);
        assert.strictEqual(isRouteSuccess(res), false, `Status "${txStatus}" must never be classified as successful`);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  await t.test('handles HTTP errors safely without leaking secrets or raw HTML', async () => {
    const originalFetch = globalThis.fetch;

    try {
      globalThis.fetch = async () => new Response(
        JSON.stringify({ status: false, message: 'Transaction reference not found' }),
        { status: 404, headers: { 'Content-Type': 'application/json' } }
      );
      await assert.rejects(
        () => verifyPaystackTransaction('ref_missing', { secretKey }),
        (err) => {
          assert.ok(err.message.includes('HTTP_404'));
          assert.ok(err.message.includes('Transaction reference not found'));
          assert.ok(!err.message.includes(secretKey));
          return true;
        }
      );

      globalThis.fetch = async () => new Response(
        '<!DOCTYPE html><html><head><title>502 Bad Gateway | Cloudflare</title></head><body>Cloudflare Ray ID: <strong>ray999</strong></body></html>',
        { status: 502, headers: { 'Content-Type': 'text/html; charset=UTF-8', 'cf-ray': 'ray999-LOS' } }
      );
      await assert.rejects(
        () => verifyPaystackTransaction('ref_waf', { secretKey }),
        (err) => {
          assert.ok(err.message.includes('HTTP_502'));
          assert.ok(err.message.includes('502 Bad Gateway | Cloudflare'));
          assert.ok(err.message.includes('Ray ID: ray999'));
          assert.ok(!err.message.includes('<html'));
          assert.ok(!err.message.includes(secretKey));
          return true;
        }
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  await t.test('handles network timeouts cleanly', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      const timeoutErr = new Error('The operation was aborted due to timeout');
      timeoutErr.name = 'TimeoutError';
      throw timeoutErr;
    };

    try {
      await assert.rejects(
        () => verifyPaystackTransaction('ref_timeout', { secretKey, timeoutMs: 250 }),
        (err) => {
          assert.ok(err.message.includes('timed out'));
          assert.ok(!err.message.includes(secretKey));
          return true;
        }
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  await t.test('rejects malformed provider responses safely', async () => {
    const originalFetch = globalThis.fetch;
    const malformedPayloads = [
      () => new Response('not-json{{{', { status: 200, headers: { 'Content-Type': 'application/json' } }),
      () => new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } }),
      () => new Response(JSON.stringify({ status: false, message: 'Bad reference' }), { status: 200 }),
      () => new Response(JSON.stringify({ status: true }), { status: 200 }),
      () => new Response(JSON.stringify({ status: true, data: {} }), { status: 200 }),
      () => new Response(JSON.stringify({ status: true, data: { status: '' } }), { status: 200 })
    ];

    try {
      for (const makeRes of malformedPayloads) {
        globalThis.fetch = async () => makeRes();
        await assert.rejects(
          () => verifyPaystackTransaction('ref_malformed', { secretKey }),
          /Paystack/
        );
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
