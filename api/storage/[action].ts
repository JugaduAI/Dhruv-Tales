import type { VercelRequest, VercelResponse } from '@vercel/node';
import { applyCorsHeaders } from '../_lib/cors.js';
import { resolveDomainAction } from '../_lib/actionDispatch.js';
import { handleStorageApiRequest } from '../_lib/storage/storageHandlers.js';

function getCorsRecord(res: VercelResponse): Record<string, string> {
  const out: Record<string, string> = {};
  const allowOrigin = res.getHeader('Access-Control-Allow-Origin');
  if (typeof allowOrigin === 'string') out['Access-Control-Allow-Origin'] = allowOrigin;
  const vary = res.getHeader('Vary');
  if (typeof vary === 'string') out.Vary = vary;
  return out;
}

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (applyCorsHeaders(req, res)) return;

  const action = resolveDomainAction(
    'storage',
    req.query?.action as string | string[] | undefined,
    req.url
  );

  const protocol = String(req.headers['x-forwarded-proto'] ?? 'http').split(',')[0].trim() || 'http';
  const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? 'localhost');
  const fullUrl = new URL(req.url || `/api/storage/${action}`, `${protocol}://${host}`);

  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) {
      headers.set(k, v.join(', '));
    } else {
      headers.set(k, String(v));
    }
  }

  const method = (req.method || 'GET').toUpperCase();
  let body: BodyInit | undefined;
  if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS' && req.body !== undefined) {
    body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
    if (!headers.has('content-type')) {
      headers.set('content-type', 'application/json');
    }
  }

  const webRequest = new Request(fullUrl.toString(), {
    method,
    headers,
    body,
  });

  const webResponse = await handleStorageApiRequest(
    action,
    webRequest,
    fullUrl,
    process.env,
    getCorsRecord(res)
  );

  res.statusCode = webResponse.status;
  webResponse.headers.forEach((value, key) => {
    res.setHeader(key, value);
  });

  if (method === 'HEAD' || !webResponse.body) {
    res.end();
    return;
  }

  const reader = webResponse.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) res.write(Buffer.from(value));
    }
  } finally {
    res.end();
  }
}
