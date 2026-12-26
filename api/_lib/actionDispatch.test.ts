import test from 'node:test';
import assert from 'node:assert/strict';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { createDomainDispatcher, resolveDomainAction } from './actionDispatch.js';

function createMockRes() {
  const headers: Record<string, string> = {};
  let statusCode = 200;
  let jsonBody: unknown = undefined;
  let ended = false;

  const res = {
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = value;
      return res;
    },
    getHeader(name: string) {
      return headers[name.toLowerCase()];
    },
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(body: unknown) {
      jsonBody = body;
      ended = true;
      return res;
    },
    end() {
      ended = true;
      return res;
    },
  } as unknown as VercelResponse;

  return {
    res,
    getStatus: () => statusCode,
    getBody: () => jsonBody,
    getHeaders: () => headers,
    isEnded: () => ended,
  };
}

test('resolveDomainAction extracts action from Vercel req.query.action or req.url fallback', () => {
  assert.equal(resolveDomainAction('coins', 'admin-adjust', '/api/coins/admin-adjust'), 'admin-adjust');
  assert.equal(resolveDomainAction('coins', ['Unlock'], '/api/coins/unlock'), 'unlock');
  assert.equal(resolveDomainAction('media', undefined, '/api/media/proxy-token?foo=1'), 'proxy-token');
  assert.equal(resolveDomainAction('media', undefined, '/api/media/nested/path'), '');
  assert.equal(resolveDomainAction('storage', undefined, '/api/other/browse'), '');
});

test('createDomainDispatcher dispatches valid routes and blocks unknown or prototype keys', async () => {
  let calledWith = '';
  const handler = createDomainDispatcher('coins', {
    wallet: (_req, res) => {
      calledWith = 'wallet';
      res.status(200).json({ ok: true, route: 'wallet' });
    },
    'admin-adjust': (_req, res) => {
      calledWith = 'admin-adjust';
      res.status(200).json({ ok: true, route: 'admin-adjust' });
    },
  });

  // Valid query action
  const okMock = createMockRes();
  await handler(
    { method: 'POST', url: '/api/coins/admin-adjust', headers: {}, query: { action: 'admin-adjust' } } as unknown as VercelRequest,
    okMock.res
  );
  assert.equal(calledWith, 'admin-adjust');
  assert.equal(okMock.getStatus(), 200);
  assert.deepEqual(okMock.getBody(), { ok: true, route: 'admin-adjust' });

  // Prototype key must return 404 (not crash or invoke Object.prototype.constructor/toString)
  const protoMock = createMockRes();
  await handler(
    { method: 'GET', url: '/api/coins/constructor', headers: {}, query: { action: 'constructor' } } as unknown as VercelRequest,
    protoMock.res
  );
  assert.equal(protoMock.getStatus(), 404);
  assert.deepEqual(protoMock.getBody(), {
    code: 'not_found',
    error: 'API route "/api/coins/constructor" not found.',
  });

  // Unknown action via URL fallback
  const unknownMock = createMockRes();
  await handler(
    { method: 'GET', url: '/api/coins/does-not-exist', headers: {}, query: {} } as unknown as VercelRequest,
    unknownMock.res
  );
  assert.equal(unknownMock.getStatus(), 404);
});
