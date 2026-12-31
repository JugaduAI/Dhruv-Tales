import {handleUniversalEdgeApiRequest} from './api/_lib/universalEdgeHandler';
import {maxRecoveryBytes,recoveryRoutes} from './api/_lib/paymentRecovery';
import dotenv from 'dotenv';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { applyCorsHeaders } from './api/_lib/cors';
import adminActionHandler from './api/admin/[action]';
import authCallbackHandler, { renderOAuthCallbackHtml } from './api/auth-callback';
import coinsActionHandler from './api/coins/[action]';
import createOrderHandler from './api/create-order';
import healthHandler from './api/health';
import mediaActionHandler from './api/media/[action]';
import sessionActionHandler from './api/session/[action]';
import storageActionHandler from './api/storage/[action]';
import translateHandler from './api/translate';
import verifyPaymentHandler from './api/verify-payment';

// Load local env files without overriding host-injected environment variables
dotenv.config({ path: '.env.local' });
dotenv.config();

type ApiHandler = (req: VercelRequest, res: VercelResponse) => Promise<void> | void;

const EXACT_API_ROUTES: Record<string, ApiHandler> = {
  '/api/health': healthHandler,
  '/api/auth-callback': authCallbackHandler,
  '/api/create-order': createOrderHandler,
  '/api/translate': translateHandler,
  '/api/verify-payment': verifyPaymentHandler,
};

const DOMAIN_API_ROUTES: Record<string, ApiHandler> = {
  admin: adminActionHandler,
  coins: coinsActionHandler,
  media: mediaActionHandler,
  session: sessionActionHandler,
  storage: storageActionHandler,
};

function resolveLocalApiHandler(normalizedPath: string): {
  handler: ApiHandler;
  action?: string;
} | null {
  if (Object.prototype.hasOwnProperty.call(EXACT_API_ROUTES, normalizedPath)) {
    return { handler: EXACT_API_ROUTES[normalizedPath] };
  }
  const match = /^\/api\/([a-z0-9-]+)\/([a-z0-9-]+)$/i.exec(normalizedPath);
  if (match) {
    const domain = match[1].toLowerCase();
    const action = match[2].toLowerCase();
    if (Object.prototype.hasOwnProperty.call(DOMAIN_API_ROUTES, domain)) {
      return { handler: DOMAIN_API_ROUTES[domain], action };
    }
  }
  return null;
}

const MAX_BODY_BYTES = 4 * 1024 * 1024; // 4 MB JSON payload cap (accommodates base64 cover image uploads)

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.txt': 'text/plain; charset=utf-8',
};

function parseQueryParams(searchParams: URLSearchParams): Record<string, string | string[]> {
  const query: Record<string, string | string[]> = {};
  for (const [key, value] of searchParams.entries()) {
    const existing = query[key];
    if (existing === undefined) {
      query[key] = value;
    } else if (Array.isArray(existing)) {
      existing.push(value);
    } else {
      query[key] = [existing, value];
    }
  }
  return query;
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        cookies[key] = decodeURIComponent(val);
      } catch {
        cookies[key] = val;
      }
    }
  }
  return cookies;
}

class PayloadTooLargeError extends Error {
  constructor() {
    super('Request body exceeds the 4 MB limit.');
    this.name = 'PayloadTooLargeError';
  }
}

async function readRequestBody(req: IncomingMessage): Promise<unknown> {
  const method = (req.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return undefined;
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.byteLength;
    if (totalBytes > MAX_BODY_BYTES) {
      throw new PayloadTooLargeError();
    }
    chunks.push(buf);
  }

  if (chunks.length === 0) return undefined;
  const raw = Buffer.concat(chunks).toString('utf8');
  const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
  if (contentType.includes('application/json')) {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return raw;
    }
  }
  return raw;
}

function decorateVercelResponse(res: ServerResponse): VercelResponse {
  const vRes = res as unknown as VercelResponse;

  vRes.status = (statusCode: number) => {
    res.statusCode = statusCode;
    return vRes;
  };

  vRes.json = (body: unknown) => {
    if (!res.headersSent) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
    }
    res.end(JSON.stringify(body));
    return vRes;
  };

  vRes.send = (body: unknown) => {
    if (body === undefined || body === null) {
      res.end();
      return vRes;
    }
    if (Buffer.isBuffer(body)) {
      if (!res.getHeader('Content-Type')) {
        res.setHeader('Content-Type', 'application/octet-stream');
      }
      res.end(body);
      return vRes;
    }
    if (typeof body === 'object') {
      return vRes.json(body);
    }
    if (!res.getHeader('Content-Type')) {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    }
    res.end(String(body));
    return vRes;
  };

  vRes.redirect = (statusOrUrl: number | string, maybeUrl?: string) => {
    const status = typeof statusOrUrl === 'number' ? statusOrUrl : 307;
    const url = typeof statusOrUrl === 'string' ? statusOrUrl : maybeUrl ?? '/';
    res.statusCode = status;
    res.setHeader('Location', url);
    res.end();
    return vRes;
  };

  return vRes;
}

async function handleApiRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL
): Promise<void> {
  if (applyCorsHeaders(req, res)) {
    return;
  }

  const normalizedPath = url.pathname.replace(/\/+$/, '') || '/';
  const resolved = resolveLocalApiHandler(normalizedPath);
  const vRes = decorateVercelResponse(res);

  if (!resolved) {
    res.setHeader('Cache-Control', 'no-store');
    vRes.status(404).json({
      code: 'not_found',
      error: `API route "${normalizedPath}" not found.`,
    });
    return;
  }

  let parsedBody: unknown;
  try {
    parsedBody = await readRequestBody(req);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      vRes.status(413).json({ code: 'payload_too_large', error: err.message });
      return;
    }
    vRes.status(400).json({ code: 'invalid_body', error: 'Unable to read request body.' });
    return;
  }

  const vReq = req as unknown as VercelRequest;
  const query = parseQueryParams(url.searchParams);
  if (resolved.action !== undefined) {
    query.action = resolved.action;
  }
  vReq.query = query;
  vReq.cookies = parseCookies(
    Array.isArray(req.headers.cookie) ? req.headers.cookie[0] : req.headers.cookie
  );
  vReq.body = parsedBody;

  try {
    await resolved.handler(vReq, vRes);
    if (!res.writableEnded && !res.headersSent) {
      res.statusCode = 204;
      res.end();
    }
  } catch (err) {
    console.error(`[server] Unhandled error in ${normalizedPath}:`, err);
    if (!res.headersSent) {
      vRes.status(500).json({
        code: 'internal_error',
        error: 'An unexpected server error occurred.',
      });
    } else if (!res.writableEnded) {
      res.end();
    }
  }
}

function serveStaticProduction(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  distDir: string
): void {
  const method = (req.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    res.statusCode = 405;
    res.end('Method Not Allowed');
    return;
  }

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(url.pathname);
  } catch {
    res.statusCode = 400;
    res.end('Bad Request');
    return;
  }

  if (decodedPath.includes('\0')) {
    res.statusCode = 400;
    res.end('Bad Request');
    return;
  }

  // Block hidden dotfiles (e.g. /.env, /.git)
  const segments = decodedPath.split('/').filter(Boolean);
  if (segments.some((seg) => seg.startsWith('.'))) {
    res.statusCode = 404;
    res.end('Not Found');
    return;
  }

  const relativePath = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
  const resolvedCandidate = path.resolve(distDir, relativePath);
  const isInsideDist =
    resolvedCandidate === distDir || resolvedCandidate.startsWith(distDir + path.sep);

  let targetFile: string | null = null;
  if (isInsideDist && fs.existsSync(resolvedCandidate) && fs.statSync(resolvedCandidate).isFile()) {
    targetFile = resolvedCandidate;
  } else if (!path.extname(relativePath)) {
    // SPA client-side route fallback -> dist/index.html
    const spaIndex = path.resolve(distDir, 'index.html');
    if (fs.existsSync(spaIndex)) {
      targetFile = spaIndex;
    }
  }

  if (!targetFile) {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Not Found');
    return;
  }

  const ext = path.extname(targetFile).toLowerCase();
  const mime = MIME_TYPES[ext] ?? 'application/octet-stream';
  res.setHeader('Content-Type', mime);
  res.setHeader('X-Content-Type-Options', 'nosniff');

  const baseName = path.basename(targetFile);
  if (targetFile.includes(`${path.sep}assets${path.sep}`)) {
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  } else if (
    ext === '.html' ||
    baseName === 'version.json' ||
    baseName === 'sw.js' ||
    baseName === 'registerSW.js'
  ) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  } else {
    res.setHeader('Cache-Control', 'public, max-age=3600');
  }

  const stat = fs.statSync(targetFile);
  res.setHeader('Content-Length', String(stat.size));
  res.statusCode = 200;

  if (method === 'HEAD') {
    res.end();
    return;
  }

  fs.createReadStream(targetFile).pipe(res);
}

// Preserve the exact signed bytes. Never JSON-parse or reserialize a webhook here.
async function relayRecovery(req:IncomingMessage,res:ServerResponse,pathname:string) {
  try {
    const chunks:Buffer[]=[];
    let length=0;
    for await (const part of req) {
      length+=part.length;
      if(length>maxRecoveryBytes){res.writeHead(413).end();return;}
      chunks.push(part);
    }
    const headers=new Headers();
    for(const [name,value] of Object.entries(req.headers)) {
      if(typeof value==='string') headers.set(name,value);
    }
    const response=await handleUniversalEdgeApiRequest(new Request('http://localhost'+pathname,{
      method:req.method,headers,body:req.method==='POST'?new Uint8Array(Buffer.concat(chunks)):undefined
    }),process.env);
    if(!response){res.writeHead(404).end();return;}
    response.headers.forEach((value,name)=>res.setHeader(name,value));
    res.statusCode=response.status;
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch {res.writeHead(503).end();}
}

export async function startPortableServer(options?: {
  port?: number;
  host?: string;
  isProd?: boolean;
  apiOnly?: boolean;
}): Promise<{ server: http.Server; port: number; close: () => Promise<void> }> {
  const isProd =
    options?.isProd ??
    (process.env.NODE_ENV === 'production' || process.argv.includes('--prod'));
  const apiOnly = options?.apiOnly ?? process.env.API_ONLY === 'true';
  const port = options?.port ?? Number(process.env.PORT || 3000);
  const host = options?.host ?? process.env.HOST ?? '0.0.0.0';
  const serverFilename = fileURLToPath(import.meta.url);
  const serverDirname = path.dirname(serverFilename);
  const distDir = path.resolve(serverDirname, 'dist');

  let viteMiddleware: ((req: IncomingMessage, res: ServerResponse, next: () => void) => void) | null =
    null;
  let closeVite: (() => Promise<void>) | null = null;

  const server = http.createServer((req, res) => {
    const rawUrl = req.url || '/';
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl, `http://${req.headers.host || 'localhost'}`);
    } catch {
      res.statusCode = 400;
      res.end('Bad Request');
      return;
    }

    const normalizedPath = parsedUrl.pathname.replace(/\/+$/, '') || '/';
    if (recoveryRoutes.includes(normalizedPath)) {
      void relayRecovery(req,res,normalizedPath);
      return;
    }
    if (normalizedPath === '/auth/callback') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.end(renderOAuthCallbackHtml());
      return;
    }

    const isViteDevSharedLib = Boolean(viteMiddleware) && parsedUrl.pathname.startsWith('/api/_lib/');
    if (!isViteDevSharedLib && (parsedUrl.pathname === '/api' || parsedUrl.pathname.startsWith('/api/'))) {
      void handleApiRequest(req, res, parsedUrl);
      return;
    }

    if (apiOnly) {
      const vRes = decorateVercelResponse(res);
      if (parsedUrl.pathname === '/' || parsedUrl.pathname === '/health') {
        vRes.status(200).json({ ok: true, service: 'dhruv-tales-api', health: '/api/health' });
      } else {
        vRes.status(404).json({ code: 'not_found', error: 'API-only mode enabled.' });
      }
      return;
    }

    if (viteMiddleware) {
      viteMiddleware(req, res, () => {
        if (!res.writableEnded) {
          res.statusCode = 404;
          res.end('Not Found');
        }
      });
      return;
    }

    serveStaticProduction(req, res, parsedUrl, distDir);
  });

  if (!isProd && !apiOnly) {
    const { createServer: createViteServer } = await import('vite');
    const hmrDisabled = process.env.DISABLE_HMR === 'true';
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: hmrDisabled ? false : true,
        ws: { server },
        allowedHosts: true,
      },
      appType: 'spa',
    });
    viteMiddleware = vite.middlewares;
    closeVite = () => vite.close();
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const boundPort = typeof addr === 'object' && addr ? addr.port : port;
  const modeLabel = apiOnly ? 'api-only' : isProd ? 'production (dist + /api)' : 'development (vite + /api)';
  console.log(`[Dhruv Tales] Listening on http://${host}:${boundPort} [${modeLabel}]`);

  return {
    server,
    port: boundPort,
    close: async () => {
      if (closeVite) await closeVite();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// Start directly when executed as main entry (`tsx server.ts` or `tsx server.ts --prod`)
const currentServerFilename = fileURLToPath(import.meta.url);
const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(currentServerFilename);

if (isDirectRun) {
  void startPortableServer().catch((err) => {
    console.error('[Dhruv Tales] Failed to start server:', err);
    process.exit(1);
  });
}
