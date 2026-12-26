import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildApiUnavailableMessage,
  createFreshSessionId,
  fetchApiJson,
  isApiRouteUnavailableResponse,
  normalizeApiBaseUrl,
  registerAccountBannedHandler,
  registerSessionReplacedHandler,
  resolveApiUrl,
} from './apiClient';

test('normalizeApiBaseUrl keeps valid http/https origins and rejects unsafe schemes', () => {
  assert.equal(normalizeApiBaseUrl(''), '');
  assert.equal(normalizeApiBaseUrl('  https://api.dhruvtales.com///  '), 'https://api.dhruvtales.com');
  assert.equal(normalizeApiBaseUrl('http://localhost:3000/'), 'http://localhost:3000');
  assert.equal(normalizeApiBaseUrl('javascript:alert(1)'), '');
  assert.equal(normalizeApiBaseUrl('ftp://files.example.com'), '');
  assert.equal(normalizeApiBaseUrl('not-a-url'), '');
});

test('resolveApiUrl supports same-origin relative paths and external API hosts without double /api', () => {
  assert.equal(resolveApiUrl('/api/session/admin', ''), '/api/session/admin');
  assert.equal(
    resolveApiUrl('/api/session/admin', 'https://api.dhruvtales.com'),
    'https://api.dhruvtales.com/api/session/admin'
  );
  assert.equal(
    resolveApiUrl('/api/storage/stream?token=abc', 'https://api.dhruvtales.com/'),
    'https://api.dhruvtales.com/api/storage/stream?token=abc'
  );
  assert.equal(
    resolveApiUrl('/api/coins/wallet', 'https://api.dhruvtales.com/api'),
    'https://api.dhruvtales.com/api/coins/wallet'
  );
  assert.equal(
    resolveApiUrl('https://other.example.com/api/test', 'https://api.dhruvtales.com'),
    'https://other.example.com/api/test'
  );
});

test('createFreshSessionId generates unique non-empty session IDs', () => {
  const a = createFreshSessionId();
  const b = createFreshSessionId();
  assert.ok(a.length >= 16);
  assert.notEqual(a, b);
});

test('buildApiUnavailableMessage surfaces server_not_configured reason directly', () => {
  const msg = buildApiUnavailableMessage('/api/session/admin', {
    serverNotConfigured: true,
    error: 'Supabase server credentials are not configured.',
  });
  assert.equal(msg, 'Supabase server credentials are not configured.');

  const fallbackMsg = buildApiUnavailableMessage('/api/session/admin', {
    serverNotConfigured: false,
  });
  assert.match(fallbackMsg, /VITE_API_BASE_URL/);
  assert.doesNotMatch(fallbackMsg, /Firebase/i);
});

test('fetchApiJson treats edge 404 not_found as unreachable while preserving domain 404s and firing interceptors', async () => {
  assert.equal(
    isApiRouteUnavailableResponse(404, {
      code: 'not_found',
      error: 'API route "/api/coins/admin-adjust" not found.',
    }),
    true
  );
  assert.equal(isApiRouteUnavailableResponse(501, { code: 'route_not_supported' }), true);
  assert.equal(isApiRouteUnavailableResponse(404, { code: 'episode_not_found' }), false);
  assert.equal(isApiRouteUnavailableResponse(403, { code: 'admin_only' }), false);

  const origFetch = globalThis.fetch;
  let replacedMsg: string | undefined;
  let bannedReason: string | null | undefined;
  const unsubReplaced = registerSessionReplacedHandler((msg) => {
    replacedMsg = msg;
  });
  const unsubBanned = registerAccountBannedHandler((reason) => {
    bannedReason = reason;
  });

  try {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          code: 'not_found',
          error: 'API route "/api/coins/admin-adjust" not found.',
        }),
        { status: 404, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;

    const edgeRes = await fetchApiJson('/api/coins/admin-adjust', { method: 'POST' });
    assert.equal(edgeRes.unreachable, true);
    assert.equal(edgeRes.ok, false);
    assert.equal(edgeRes.status, 404);

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          code: 'episode_not_found',
          error: 'Episode not found.',
        }),
        { status: 404, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;

    const domainRes = await fetchApiJson<{ code?: string }>('/api/coins/pricing', {
      method: 'POST',
    });
    assert.equal(domainRes.unreachable, false);
    assert.equal(domainRes.ok, false);
    assert.equal(domainRes.status, 404);
    assert.equal(domainRes.code, 'episode_not_found');

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          code: 'SESSION_REPLACED',
          error: 'Signed in on another device.',
        }),
        { status: 401, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;

    const replacedRes = await fetchApiJson('/api/coins/wallet', { method: 'GET' });
    assert.equal(replacedRes.status, 401);
    assert.equal(replacedMsg, 'Signed in on another device.');

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          code: 'account_banned',
          reason: 'Terms violation',
          error: 'Account suspended.',
        }),
        { status: 403, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;

    const bannedRes = await fetchApiJson('/api/coins/wallet', { method: 'GET' });
    assert.equal(bannedRes.status, 403);
    assert.equal(bannedReason, 'Terms violation');
  } finally {
    unsubReplaced();
    unsubBanned();
    globalThis.fetch = origFetch;
  }
});
