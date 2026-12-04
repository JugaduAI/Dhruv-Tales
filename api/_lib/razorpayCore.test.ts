import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeRazorpaySignature,
  createRazorpayOrder,
  RazorpayApiError,
  resolveRazorpayCredentials,
  sanitizeOrderReceipt,
  validateOrderAmountPaise,
  validateOrderCurrency,
  verifyRazorpayPaymentSignature,
} from './razorpayCore.js';

test('validateOrderAmountPaise enforces minimum 100 paise and rejects invalid values', () => {
  assert.equal(validateOrderAmountPaise(100), 100);
  assert.equal(validateOrderAmountPaise(4900), 4900);
  assert.equal(validateOrderAmountPaise('12900'), 12900);

  assert.throws(() => validateOrderAmountPaise(99), RazorpayApiError);
  assert.throws(() => validateOrderAmountPaise(0), RazorpayApiError);
  assert.throws(() => validateOrderAmountPaise(-500), RazorpayApiError);
  assert.throws(() => validateOrderAmountPaise(100.5), RazorpayApiError);
  assert.throws(() => validateOrderAmountPaise('abc'), RazorpayApiError);
  assert.throws(() => validateOrderAmountPaise(999_999_999), RazorpayApiError);
});

test('validateOrderCurrency and sanitizeOrderReceipt normalize cleanly', () => {
  assert.equal(validateOrderCurrency(undefined), 'INR');
  assert.equal(validateOrderCurrency('inr'), 'INR');
  assert.equal(validateOrderCurrency('usd'), 'USD');
  assert.throws(() => validateOrderCurrency('IN'), RazorpayApiError);
  assert.throws(() => validateOrderCurrency('123'), RazorpayApiError);

  const sanitized = sanitizeOrderReceipt('receipt #1 / user@test.com '.repeat(4));
  assert.ok(sanitized.length > 0 && sanitized.length <= 40);
  assert.equal(/[^a-zA-Z0-9._-]/.test(sanitized), false);
});

test('createRazorpayOrder sends Basic auth to Razorpay Orders API and maps 401/500 errors cleanly', async () => {
  let capturedUrl = '';
  let capturedAuth = '';
  let capturedBody: Record<string, unknown> = {};

  const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    capturedUrl = String(url);
    const headers = init?.headers as Record<string, string>;
    capturedAuth = headers?.Authorization ?? '';
    capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    return new Response(
      JSON.stringify({ id: 'order_Test123456', amount: 4900, currency: 'INR' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  const order = await createRazorpayOrder(
    { amount: 4900, currency: 'INR', receipt: 'rcpt_starter_50' },
    { RAZORPAY_KEY_ID: 'rzp_test_dummy', RAZORPAY_KEY_SECRET: 'dummy_secret_value' },
    mockFetch
  );

  assert.equal(capturedUrl, 'https://api.razorpay.com/v1/orders');
  assert.equal(capturedAuth, `Basic ${btoa('rzp_test_dummy:dummy_secret_value')}`);
  assert.equal(capturedBody.amount, 4900);
  assert.equal(capturedBody.currency, 'INR');
  assert.equal(order.order_id, 'order_Test123456');
  assert.equal(order.key_id, 'rzp_test_dummy');

  // Auth failure -> 401
  const authFailFetch = (async () =>
    new Response(JSON.stringify({ error: { description: 'Authentication failed' } }), {
      status: 401,
    })) as typeof fetch;

  await assert.rejects(
    () =>
      createRazorpayOrder(
        { amount: 4900 },
        { RAZORPAY_KEY_ID: 'bad', RAZORPAY_KEY_SECRET: 'bad' },
        authFailFetch
      ),
    (err: unknown) => err instanceof RazorpayApiError && err.status === 401
  );

  // Upstream API failure -> 500
  const serverFailFetch = (async () =>
    new Response(JSON.stringify({ error: { description: 'Gateway error' } }), {
      status: 502,
    })) as typeof fetch;

  await assert.rejects(
    () =>
      createRazorpayOrder(
        { amount: 4900 },
        { RAZORPAY_KEY_ID: 'rzp_test_dummy', RAZORPAY_KEY_SECRET: 'dummy_secret_value' },
        serverFailFetch
      ),
    (err: unknown) => err instanceof RazorpayApiError && err.status === 500
  );
});

test('verifyRazorpayPaymentSignature verifies HMAC-SHA256(order_id|payment_id) and rejects tampering', async () => {
  const env = {
    RAZORPAY_KEY_ID: 'rzp_test_dummy',
    RAZORPAY_KEY_SECRET: 'super_secret_test_key_123',
  };
  const orderId = 'order_ABC123';
  const paymentId = 'pay_XYZ789';
  const validSig = await computeRazorpaySignature(orderId, paymentId, env.RAZORPAY_KEY_SECRET);

  const ok = await verifyRazorpayPaymentSignature(
    {
      razorpay_order_id: orderId,
      razorpay_payment_id: paymentId,
      razorpay_signature: validSig,
    },
    env
  );
  assert.equal(ok.verified, true);
  assert.equal(ok.order_id, orderId);
  assert.equal(ok.payment_id, paymentId);

  // Tampered signature -> 400
  const badSig = `${validSig.slice(0, -2)}${validSig.endsWith('aa') ? 'bb' : 'aa'}`;
  await assert.rejects(
    () =>
      verifyRazorpayPaymentSignature(
        {
          razorpay_order_id: orderId,
          razorpay_payment_id: paymentId,
          razorpay_signature: badSig,
        },
        env
      ),
    (err: unknown) => err instanceof RazorpayApiError && err.status === 400
  );

  // Tampered payment_id -> 400
  await assert.rejects(
    () =>
      verifyRazorpayPaymentSignature(
        {
          razorpay_order_id: orderId,
          razorpay_payment_id: 'pay_TAMPERED',
          razorpay_signature: validSig,
        },
        env
      ),
    (err: unknown) => err instanceof RazorpayApiError && err.status === 400
  );

  // Missing fields -> 400
  await assert.rejects(
    () =>
      verifyRazorpayPaymentSignature(
        {
          razorpay_order_id: orderId,
          razorpay_payment_id: '',
          razorpay_signature: validSig,
        },
        env
      ),
    (err: unknown) => err instanceof RazorpayApiError && err.status === 400 && err.code === 'missing_fields'
  );
});

test('resolveRazorpayCredentials accepts VITE_RAZORPAY_KEY_ID fallback and requires RAZORPAY_KEY_SECRET', async () => {
  const withViteFallback = await resolveRazorpayCredentials({
    VITE_RAZORPAY_KEY_ID: 'rzp_live_fallback123',
    RAZORPAY_KEY_SECRET: 'live_secret_xyz',
  });
  assert.deepEqual(withViteFallback, {
    keyId: 'rzp_live_fallback123',
    keySecret: 'live_secret_xyz',
  });

  const missingSecret = await resolveRazorpayCredentials({
    RAZORPAY_KEY_ID: 'rzp_live_123',
  });
  assert.equal(missingSecret, null);
});
