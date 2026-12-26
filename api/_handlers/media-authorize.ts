import type { VercelRequest, VercelResponse } from '@vercel/node';
import { applyCorsHeaders } from '../_lib/cors.js';
import { handleStorageApiRequest } from '../_lib/storage/storageHandlers.js';

/**
 * Legacy route adapter: /api/media/authorize now delegates directly to the
 * provider-independent Backblaze B2 / Gcore CDN playback authorization handler
 * (/api/storage/playback-url).
 */
export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (applyCorsHeaders(req, res)) return;

  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost').split(',')[0].trim();
  const url = new URL(req.url || '/api/media/authorize', `${proto}://${host}`);

  const headers = new Headers();
  for (const [key, val] of Object.entries(req.headers)) {
    if (typeof val === 'string') headers.set(key, val);
    else if (Array.isArray(val)) headers.set(key, val.join(', '));
  }

  const bodyStr =
    req.method === 'GET' || req.method === 'HEAD'
      ? undefined
      : typeof req.body === 'string'
        ? req.body
        : req.body !== undefined
          ? JSON.stringify(req.body)
          : undefined;

  const fetchReq = new Request(url.toString(), {
    method: req.method || 'POST',
    headers,
    body: bodyStr,
  });

  const resp = await handleStorageApiRequest('playback-url', fetchReq, url, process.env, {});
  res.status(resp.status);
  resp.headers.forEach((value, key) => {
    res.setHeader(key, value);
  });
  const buf = Buffer.from(await resp.arrayBuffer());
  res.end(buf);
}
