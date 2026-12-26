import assert from 'node:assert/strict';
import test from 'node:test';
import { build as esbuild } from 'esbuild';
import {
  handleUniversalEdgeApiRequest,
  signEdgeProxyToken,
  verifyEdgeProxyToken,
  type UniversalEdgeEnv,
} from './universalEdgeHandler.js';

test('Cloudflare Workers Error 10021 guard: worker.ts bundles cleanly with zero Node built-ins and zero global-scope disallowed ops', async () => {
  // 1. Bundle worker.ts as a neutral/browser ESM module (same constraint as Wrangler / Cloudflare Workers)
  const result = await esbuild({
    entryPoints: ['worker.ts'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
  });

  assert.equal(result.errors.length, 0);
  const code = result.outputFiles[0]?.text ?? '';
  assert.ok(code.length > 500, 'Expected non-empty bundled worker script');
  assert.equal(code.includes('node:crypto'), false, 'Worker bundle must not import node:crypto');
  assert.equal(code.includes('node:fs'), false, 'Worker bundle must not import node:fs');

  // 2. Execute the bundled module with global crypto.getRandomValues, fetch, setTimeout, and setInterval
  // throwing — replicating Cloudflare Workers startup snapshot enforcement (Error 10021).
  const origGetRandomValues = crypto.getRandomValues.bind(crypto);
  const origFetch = globalThis.fetch;
  const origSetTimeout = globalThis.setTimeout;
  const origSetInterval = globalThis.setInterval;

  const throwGlobal = (name: string) => () => {
    throw new Error(`Disallowed global-scope operation during startup: ${name}`);
  };

  Object.defineProperty(crypto, 'getRandomValues', {
    value: throwGlobal('crypto.getRandomValues'),
    configurable: true,
  });
  globalThis.fetch = throwGlobal('fetch') as typeof fetch;
  globalThis.setTimeout = throwGlobal('setTimeout') as unknown as typeof setTimeout;
  globalThis.setInterval = throwGlobal('setInterval') as unknown as typeof setInterval;

  try {
    const dataUrl = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
    const workerModule = (await import(dataUrl)) as {
      default?: { fetch?: (req: Request, env: Record<string, unknown>) => Promise<Response> };
    };
    assert.equal(typeof workerModule.default?.fetch, 'function');
  } finally {
    Object.defineProperty(crypto, 'getRandomValues', {
      value: origGetRandomValues,
      configurable: true,
    });
    globalThis.fetch = origFetch;
    globalThis.setTimeout = origSetTimeout;
    globalThis.setInterval = origSetInterval;
  }
});

test('handleUniversalEdgeApiRequest serves /api/health, CORS preflight, and passes non-API routes through', async () => {
  const env: UniversalEdgeEnv = {
    ALLOWED_ORIGINS: 'https://stories.example.com',
  };

  const nonApi = await handleUniversalEdgeApiRequest(
    new Request('https://tales.example.com/story/trinetra'),
    env
  );
  assert.equal(nonApi, null);

  const healthRes = await handleUniversalEdgeApiRequest(
    new Request('https://tales.example.com/api/health', {
      headers: { Origin: 'https://stories.example.com' },
    }),
    env,
    'dhruv-tales-test'
  );
  assert.ok(healthRes);
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.headers.get('access-control-allow-origin'), 'https://stories.example.com');
  const body = (await healthRes.json()) as Record<string, unknown>;
  assert.equal(body.ok, true);
  assert.equal(body.service, 'dhruv-tales-test');
  assert.equal(body.driveConfigured, false);

  const preflight = await handleUniversalEdgeApiRequest(
    new Request('https://tales.example.com/api/drive/browse', {
      method: 'OPTIONS',
      headers: { Origin: 'https://stories.example.com' },
    }),
    env
  );
  assert.ok(preflight);
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://stories.example.com');
});

test('handleUniversalEdgeApiRequest enforces auth on Drive endpoints and blocks direct browser tab downloads', async () => {
  const env: UniversalEdgeEnv = {};

  const browseRes = await handleUniversalEdgeApiRequest(
    new Request('https://tales.example.com/api/drive/browse'),
    env
  );
  assert.ok(browseRes);
  assert.equal(browseRes.status, 401);

  const resolveRes = await handleUniversalEdgeApiRequest(
    new Request('https://tales.example.com/api/drive/resolve-path', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'Trinetra/EP_1.wav' }),
    }),
    env
  );
  assert.ok(resolveRes);
  assert.equal(resolveRes.status, 401);

  const docNavRes = await handleUniversalEdgeApiRequest(
    new Request('https://tales.example.com/api/media/proxy?token=v1.invalid', {
      headers: { 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate' },
    }),
    env
  );
  assert.ok(docNavRes);
  assert.equal(docNavRes.status, 403);
});

test('edge proxy tokens encrypt Drive IDs and verify consistently using Service Account-derived keys across isolates', async () => {
  const env: UniversalEdgeEnv = {
    GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON: JSON.stringify({
      client_email: 'drive-reader@dhruv-tales.iam.gserviceaccount.com',
      private_key: '-----BEGIN PRIVATE KEY-----\nTESTKEYMATERIAL1234567890\n-----END PRIVATE KEY-----\n',
    }),
  };

  const token = await signEdgeProxyToken(
    {
      kind: 'drive',
      target: '1LU6N-yTrSr_ieVVzZ0exq_6MbIcGEC4h',
      format: 'audio',
      exp: Date.now() + 60_000,
    },
    env
  );

  assert.ok(token.startsWith('v1.'));
  assert.equal(token.includes('1LU6N'), false);

  const verified = await verifyEdgeProxyToken(token, env);
  assert.equal(verified.valid, true);
  if (verified.valid) {
    assert.equal(verified.payload.kind, 'drive');
    assert.equal(verified.payload.target, '1LU6N-yTrSr_ieVVzZ0exq_6MbIcGEC4h');
    assert.equal(verified.payload.format, 'audio');
  }

  // Tampered token must fail authenticated AES-GCM decryption
  const tampered = `${token.slice(0, -4)}AAAA`;
  const failed = await verifyEdgeProxyToken(tampered, env);
  assert.equal(failed.valid, false);
});

test('Service Account parser handles raw newlines in pasted JSON, outer quotes, base64, Cloudflare Secrets Store bindings, and clear diagnostics', async () => {
  const { parseServiceAccountJsonString, resolveDriveServiceAccountCredsAsync } = await import(
    './driveServiceAccount.js'
  );

  // 1. Raw unescaped newlines inside private_key (common when pasting JSON into web secret inputs)
  const rawNewlineJson = `{
    "type": "service_account",
    "client_email": "drive-reader@dhruv-tales.iam.gserviceaccount.com",
    "private_key": "-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj
-----END PRIVATE KEY-----
"
  }`;
  const parsedRaw = parseServiceAccountJsonString(rawNewlineJson);
  assert.ok(parsedRaw);
  assert.equal(parsedRaw.clientEmail, 'drive-reader@dhruv-tales.iam.gserviceaccount.com');
  assert.ok(parsedRaw.privateKey.includes('BEGIN PRIVATE KEY'));

  // 2. Outer single quotes around JSON
  const quoted = `'{"client_email":"sa@dhruv-tales.iam.gserviceaccount.com","private_key":"-----BEGIN PRIVATE KEY-----\\\\nABC\\\\n-----END PRIVATE KEY-----"}'`;
  const parsedQuoted = parseServiceAccountJsonString(quoted);
  assert.ok(parsedQuoted);
  assert.equal(parsedQuoted.clientEmail, 'sa@dhruv-tales.iam.gserviceaccount.com');

  // 3. Cloudflare Secrets Store binding ({ get(): Promise<string> })
  const storeRes = await resolveDriveServiceAccountCredsAsync({
    GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON: {
      get: async () => rawNewlineJson,
    },
  });
  assert.equal(storeRes.diagnostic.status, 'ok');
  assert.equal(storeRes.creds?.clientEmail, 'drive-reader@dhruv-tales.iam.gserviceaccount.com');

  // 4. Cloudflare Type: JSON variable (already parsed into a plain JS object)
  const jsonObjRes = await resolveDriveServiceAccountCredsAsync({
    GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON: {
      type: 'service_account',
      client_email: 'json-binding@dhruv-tales.iam.gserviceaccount.com',
      private_key: '-----BEGIN PRIVATE KEY-----\nXYZ\n-----END PRIVATE KEY-----\n',
    },
  });
  assert.equal(jsonObjRes.diagnostic.status, 'ok');
  assert.equal(jsonObjRes.creds?.clientEmail, 'json-binding@dhruv-tales.iam.gserviceaccount.com');

  // 5. Custom-named secret binding fallback
  const customNameRes = await resolveDriveServiceAccountCredsAsync({
    MY_CUSTOM_DRIVE_KEY: rawNewlineJson,
  } as unknown as UniversalEdgeEnv);
  assert.equal(customNameRes.diagnostic.status, 'ok');
  assert.equal(customNameRes.creds?.clientEmail, 'drive-reader@dhruv-tales.iam.gserviceaccount.com');

  // 6. Distinguishes missing_env (with runtimeBindingsCount) vs invalid_json
  const missingRes = await resolveDriveServiceAccountCredsAsync({});
  assert.equal(missingRes.diagnostic.status, 'missing_env');
  assert.equal(missingRes.diagnostic.runtimeBindingsCount, 0);

  const invalidRes = await resolveDriveServiceAccountCredsAsync({
    GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON: 'not-valid-json-at-all',
  });
  assert.equal(invalidRes.diagnostic.status, 'invalid_json');
});

test('edge /api/verify-payment credits Stars via Supabase credit_stars RPC and blocks package-swap tampering', async () => {
  const { computeRazorpaySignature } = await import('./razorpayCore.js');
  const origFetch = globalThis.fetch;

  const orderId = 'order_TestOrder12345';
  const paymentId = 'pay_TestPayment98765';
  const secret = 'rzp_test_secret_1234567890';
  const signature = await computeRazorpaySignature(orderId, paymentId, secret);

  const env: UniversalEdgeEnv = {
    RAZORPAY_KEY_ID: 'rzp_test_key123',
    RAZORPAY_KEY_SECRET: secret,
    SUPABASE_URL: 'https://demo.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-secret-test',
  };

  let rpcCalled = false;
  const rpcCalls: Record<string, unknown>[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

    if (url === 'https://demo.supabase.co/auth/v1/user') {
      return new Response(JSON.stringify({ id: '11111111-1111-1111-1111-111111111111', email: 'user@example.com' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.startsWith('https://demo.supabase.co/rest/v1/profiles')) {
      return new Response(
        JSON.stringify([{ id: '11111111-1111-1111-1111-111111111111', role: 'listener', banned: false }]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.startsWith('https://demo.supabase.co/rest/v1/sessions')) {
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.startsWith('https://demo.supabase.co/rest/v1/coin_packages')) {
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.startsWith('https://api.razorpay.com/v1/orders/')) {
      return new Response(
        JSON.stringify({
          id: orderId,
          amount: 4900,
          currency: 'INR',
          notes: { packageId: 'pkg-starter-50' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url === 'https://demo.supabase.co/rest/v1/rpc/credit_stars') {
      rpcCalled = true;
      rpcCalls.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          status: 'credited',
          wallet: {
            uid: '11111111-1111-1111-1111-111111111111',
            balance: 50,
            lifetimePurchased: 50,
            lifetimeSpent: 0,
            updatedAt: Date.now(),
          },
          transaction: {
            id: `rzp_${paymentId}`,
            uid: '11111111-1111-1111-1111-111111111111',
            type: 'purchase',
            amount: 50,
            balanceAfter: 50,
            createdAt: Date.now(),
            note: `Razorpay payment ${paymentId}: Starter Pack`,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response('Not Found', { status: 404 });
  }) as typeof fetch;

  try {
    // 1. Valid purchase credits Stars and returns wallet + receipt
    const okRes = await handleUniversalEdgeApiRequest(
      new Request('https://tales.example.com/api/verify-payment', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer valid-supabase-jwt',
        },
        body: JSON.stringify({
          razorpay_order_id: orderId,
          razorpay_payment_id: paymentId,
          razorpay_signature: signature,
          packageId: 'pkg-starter-50',
        }),
      }),
      env
    );
    assert.ok(okRes);
    assert.equal(okRes.status, 200);
    const okData = (await okRes.json()) as Record<string, unknown>;
    assert.equal(okData.verified, true);
    assert.equal(okData.credited, true);
    assert.equal(rpcCalled, true);
    assert.equal((okData.wallet as { balance?: number })?.balance, 50);
    assert.equal(rpcCalls[0]?.p_stars, 50);
    assert.equal(rpcCalls[0]?.p_payment_id, paymentId);

    // 2. Tampered packageId swap (paid ₹49 order, claiming ₹699 Patron Vault) must be rejected
    rpcCalled = false;
    const swapRes = await handleUniversalEdgeApiRequest(
      new Request('https://tales.example.com/api/verify-payment', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer valid-supabase-jwt',
        },
        body: JSON.stringify({
          razorpay_order_id: orderId,
          razorpay_payment_id: paymentId,
          razorpay_signature: signature,
          packageId: 'pkg-patron-1000',
        }),
      }),
      env
    );
    assert.ok(swapRes);
    assert.equal(swapRes.status, 400);
    assert.equal(rpcCalled, false);

    // 3. Missing SUPABASE_SERVICE_ROLE_KEY returns explicit 503 with credited:false (not silent 200)
    const misconfiguredRes = await handleUniversalEdgeApiRequest(
      new Request('https://tales.example.com/api/verify-payment', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer valid-supabase-jwt',
        },
        body: JSON.stringify({
          razorpay_order_id: orderId,
          razorpay_payment_id: paymentId,
          razorpay_signature: signature,
          packageId: 'pkg-starter-50',
        }),
      }),
      {
        RAZORPAY_KEY_ID: 'rzp_test_key123',
        RAZORPAY_KEY_SECRET: secret,
        SUPABASE_URL: 'https://demo.supabase.co',
      }
    );
    assert.ok(misconfiguredRes);
    assert.equal(misconfiguredRes.status, 503);
    const misData = (await misconfiguredRes.json()) as Record<string, unknown>;
    assert.equal(misData.credited, false);
    assert.ok(String(misData.error ?? '').includes('SUPABASE_SERVICE_ROLE_KEY'));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('edge /api/media/authorize mints signed /api/media/stream URLs for authorized Drive episodes and blocks unpaid guests', async () => {
  const origFetch = globalThis.fetch;
  const driveId = '1AbCdEfGhIjKlMnOpQrStUvWxYz012345';
  const env = {
    SUPABASE_URL: 'https://demo.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-secret',
    MEDIA_SIGNING_SECRET: 'unit-test-signing-secret-0123456789abcdef',
  };

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('/rest/v1/episodes?id=eq.ep-free-1')) {
      return new Response(
        JSON.stringify([
          {
            id: 'ep-free-1',
            story_id: 'story-1',
            episode_number: 1,
            title: 'Episode 1',
            title_hi: 'एपिसोड 1',
            duration_sec: 125,
            price_stars: 0,
            media_ref: { provider: 'drive', id: driveId, type: 'audio' },
            audio_ref: { provider: 'drive', id: driveId, type: 'audio' },
            video_media_ref: { provider: 'drive', id: driveId, type: 'video' },
            is_deleted: false,
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/rest/v1/episodes?id=eq.ep-paid-2')) {
      return new Response(
        JSON.stringify([
          {
            id: 'ep-paid-2',
            story_id: 'story-1',
            episode_number: 2,
            title: 'Episode 2',
            title_hi: 'एपिसोड 2',
            duration_sec: 240,
            price_stars: 20,
            media_ref: { provider: 'drive', id: driveId, type: 'audio' },
            audio_ref: { provider: 'drive', id: driveId, type: 'audio' },
            is_deleted: false,
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/rest/v1/stories?id=eq.story-1')) {
      return new Response(
        JSON.stringify([
          {
            id: 'story-1',
            slug: 'story-1',
            title: 'Real Story',
            title_hi: 'Real Story',
            visibility: 'published',
            format: 'hybrid',
            is_deleted: false,
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/rest/v1/economy_settings')) {
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response('Not Found', { status: 404 });
  }) as typeof fetch;

  try {
    // 1. Free episode authorizes cleanly and never leaks raw Drive file ID
    const freeRes = await handleUniversalEdgeApiRequest(
      new Request('https://tales.example.com/api/media/authorize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ episodeId: 'ep-free-1', format: 'video' }),
      }),
      env
    );
    assert.ok(freeRes);
    assert.equal(freeRes.status, 200);
    const freeData = (await freeRes.json()) as Record<string, unknown>;
    assert.equal(freeData.ok, true);
    assert.ok(String(freeData.streamUrl ?? '').startsWith('/api/media/stream?token='));
    assert.equal(freeData.url, freeData.streamUrl);
    assert.equal(String(freeData.streamUrl).includes(driveId), false);

    // 2. Paid episode rejects unauthenticated guest with 401
    const paidRes = await handleUniversalEdgeApiRequest(
      new Request('https://tales.example.com/api/media/authorize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ episodeId: 'ep-paid-2', format: 'audio' }),
      }),
      env
    );
    assert.ok(paidRes);
    assert.equal(paidRes.status, 401);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('edge admin routes enforce administrator role and execute pricing/wallet actions', async () => {
  const origFetch = globalThis.fetch;
  const adminUid = '11111111-1111-1111-1111-111111111111';
  const listenerUid = '22222222-2222-2222-2222-222222222222';
  const env = {
    SUPABASE_URL: 'https://demo.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-secret',
  };

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const authHeader =
      init?.headers && typeof init.headers === 'object'
        ? (init.headers as Record<string, string>).Authorization ||
          (init.headers as Record<string, string>).authorization ||
          ''
        : '';

    if (url === 'https://demo.supabase.co/auth/v1/user') {
      if (authHeader.includes('admin-jwt')) {
        return new Response(JSON.stringify({ id: adminUid, email: 'admin@example.com' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ id: listenerUid, email: 'user@example.com' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes(`/rest/v1/profiles?id=eq.${adminUid}`)) {
      return new Response(
        JSON.stringify([{ id: adminUid, email: 'admin@example.com', role: 'admin', banned: false, is_disabled: false }]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes(`/rest/v1/profiles?id=eq.${listenerUid}`)) {
      return new Response(
        JSON.stringify([{ id: listenerUid, email: 'user@example.com', role: 'listener', banned: false, is_disabled: false }]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/rest/v1/episodes?id=eq.ep-1') && init?.method === 'PATCH') {
      return new Response(JSON.stringify([{ id: 'ep-1', title: 'Ep 1', price_stars: 15 }]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/rest/v1/audit_logs')) {
      return new Response('', { status: 201 });
    }
    return new Response('Not Found', { status: 404 });
  }) as typeof fetch;

  try {
    // Listener gets 403 on admin-only routes
    const deniedRes = await handleUniversalEdgeApiRequest(
      new Request('https://tales.example.com/api/coins/pricing', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer listener-jwt' },
        body: JSON.stringify({ target: 'episode_price', episodeId: 'ep-1', priceCoins: 15 }),
      }),
      env
    );
    assert.ok(deniedRes);
    assert.equal(deniedRes.status, 403);

    // Admin succeeds cleanly
    const okRes = await handleUniversalEdgeApiRequest(
      new Request('https://tales.example.com/api/coins/pricing', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-jwt' },
        body: JSON.stringify({ target: 'episode_price', episodeId: 'ep-1', priceCoins: 15 }),
      }),
      env
    );
    assert.ok(okRes);
    assert.equal(okRes.status, 200);
    const data = (await okRes.json()) as Record<string, unknown>;
    assert.equal(data.updated, true);
    assert.equal(data.priceCoins, 15);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('edge /api/session/status validates UUID and returns only boolean banned state for live unban auto-refresh', async () => {
  const origFetch = globalThis.fetch;
  const targetUid = '33333333-3333-4333-8333-333333333333';
  const env = {
    SUPABASE_URL: 'https://demo.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-secret',
  };
  let isBannedInDb = true;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes(`/rest/v1/profiles?id=eq.${targetUid}`)) {
      return new Response(
        JSON.stringify([{ banned: isBannedInDb, is_disabled: isBannedInDb }]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response('Not Found', { status: 404 });
  }) as typeof fetch;

  try {
    const badRes = await handleUniversalEdgeApiRequest(
      new Request('https://tales.example.com/api/session/status?uid=not-a-uuid', { method: 'GET' }),
      env
    );
    assert.ok(badRes);
    assert.equal(badRes.status, 400);

    const bannedRes = await handleUniversalEdgeApiRequest(
      new Request(`https://tales.example.com/api/session/status?uid=${targetUid}`, { method: 'GET' }),
      env
    );
    assert.ok(bannedRes);
    assert.equal(bannedRes.status, 200);
    const bannedBody = (await bannedRes.json()) as Record<string, unknown>;
    assert.deepEqual(bannedBody, { ok: true, banned: true });

    // Admin unbans user in DB -> status flips immediately to banned: false
    isBannedInDb = false;
    const unbannedRes = await handleUniversalEdgeApiRequest(
      new Request(`https://tales.example.com/api/session/status?uid=${targetUid}`, { method: 'GET' }),
      env
    );
    assert.ok(unbannedRes);
    assert.equal(unbannedRes.status, 200);
    const unbannedBody = (await unbannedRes.json()) as Record<string, unknown>;
    assert.deepEqual(unbannedBody, { ok: true, banned: false });
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('edge /api/coins/ad-reward enforces auth, completion, daily cap, disabled state, and credits Stars via admin_adjust_wallet RPC', async () => {
  const origFetch = globalThis.fetch;
  const uid = '44444444-4444-4444-4444-444444444444';
  const env: UniversalEdgeEnv = {
    SUPABASE_URL: 'https://demo.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-secret',
  };

  let adEnabled = true;
  let dailyLimit = 2;
  let rewardStars = 7;
  let existingAdTxs = 0;
  let lastRpcBody: Record<string, unknown> | null = null;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith('/auth/v1/user')) {
      return new Response(
        JSON.stringify({ id: uid, email: 'listener@example.com' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes(`/rest/v1/profiles?id=eq.${uid}`)) {
      return new Response(
        JSON.stringify([{ id: uid, role: 'listener', banned: false, is_disabled: false }]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/rest/v1/site_settings')) {
      return new Response(
        JSON.stringify([
          {
            branding: {
              rewardedAdConfig: {
                enabled: adEnabled,
                rewardStars,
                dailyLimit,
                adDurationSec: 10,
                provider: 'preview_timer',
              },
            },
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/rest/v1/transactions?select=id')) {
      return new Response(
        JSON.stringify(Array.from({ length: existingAdTxs }, (_, i) => ({ id: `tx_${i}` }))),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/rest/v1/rpc/admin_adjust_wallet')) {
      lastRpcBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          ok: true,
          wallet: { uid, balance: rewardStars, lifetimePurchased: 0, lifetimeSpent: 0 },
          transaction: { id: 'tx_adm_1', type: 'bonus', amount: rewardStars },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response('Not Found', { status: 404 });
  }) as typeof fetch;

  try {
    // 1. Method guard
    const getRes = await handleUniversalEdgeApiRequest(
      new Request('https://tales.example.com/api/coins/ad-reward', { method: 'GET' }),
      env
    );
    assert.equal(getRes?.status, 405);

    // 2. Auth guard
    const noAuthRes = await handleUniversalEdgeApiRequest(
      new Request('https://tales.example.com/api/coins/ad-reward', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ completed: true }),
      }),
      env
    );
    assert.equal(noAuthRes?.status, 401);

    // 3. Reject incomplete ad
    const incompleteRes = await handleUniversalEdgeApiRequest(
      new Request('https://tales.example.com/api/coins/ad-reward', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer test-jwt',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ completed: false }),
      }),
      env
    );
    assert.equal(incompleteRes?.status, 400);

    // 4. Successful reward credit
    const okRes = await handleUniversalEdgeApiRequest(
      new Request('https://tales.example.com/api/coins/ad-reward', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer test-jwt',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ completed: true, adapter: 'preview_timer' }),
      }),
      env
    );
    assert.equal(okRes?.status, 200);
    const okBody = (await okRes?.json()) as Record<string, unknown>;
    assert.equal(okBody.ok, true);
    assert.equal(okBody.starsAwarded, 7);
    assert.equal(okBody.watchedToday, 1);
    assert.equal(okBody.dailyLimit, 2);
    assert.ok(lastRpcBody);
    const rpcBody = lastRpcBody as Record<string, unknown>;
    assert.equal(rpcBody.p_user, uid);
    assert.equal(rpcBody.p_type, 'bonus');
    assert.equal(rpcBody.p_stars, 7);
    assert.ok(String(rpcBody.p_note ?? '').startsWith('[Ad Reward]'));

    // 5. Daily cap enforced
    existingAdTxs = 2;
    const capRes = await handleUniversalEdgeApiRequest(
      new Request('https://tales.example.com/api/coins/ad-reward', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer test-jwt',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ completed: true }),
      }),
      env
    );
    assert.equal(capRes?.status, 429);
    const capBody = (await capRes?.json()) as Record<string, unknown>;
    assert.equal(capBody.code, 'daily_limit_reached');

    // 6. Disabled by admin
    existingAdTxs = 0;
    adEnabled = false;
    const disabledRes = await handleUniversalEdgeApiRequest(
      new Request('https://tales.example.com/api/coins/ad-reward', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer test-jwt',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ completed: true }),
      }),
      env
    );
    assert.equal(disabledRes?.status, 429);
    const disabledBody = (await disabledRes?.json()) as Record<string, unknown>;
    assert.equal(disabledBody.code, 'disabled');
  } finally {
    globalThis.fetch = origFetch;
  }
});
