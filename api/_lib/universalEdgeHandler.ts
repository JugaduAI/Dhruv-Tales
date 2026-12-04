import {
  browseDriveFolder,
  DriveServiceAccountError,
  fetchDriveStreamWithServiceAccount,
  getDriveFileMetadataWithServiceAccount,
  isDriveServiceAccountConfiguredAsync,
  resolveDriveFileByPath,
  resolveDriveServiceAccountCredsAsync,
  type DriveServiceAccountEnv,
} from './driveServiceAccount.js';
import {
  createRazorpayOrder,
  isRazorpayConfigured,
  RazorpayApiError,
  verifyRazorpayPaymentSignature,
  type RazorpayEnv,
} from './razorpayCore.js';
import {
  buildDriveDownloadUrl,
  extractDriveIdStrict,
  isDirectBrowserDownloadRequest,
  isSafePublicMediaUrl,
  isValidDriveFileId,
  normalizeUpstreamMediaUrl,
  parseDriveConfirmFormUrl,
  sanitizeMediaContentType,
  validateRangeHeader,
} from './mediaProxySecurity.js';

export interface UniversalEdgeEnv extends DriveServiceAccountEnv, RazorpayEnv {
  MEDIA_SIGNING_SECRET?: string;
  ALLOWED_ORIGINS?: string;
  SUPABASE_URL?: string;
  SUPABASE_ANON_KEY?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
}

interface EdgeProxyPayload {
  kind: 'drive' | 'url';
  target: string;
  format: 'audio' | 'video';
  exp: number;
}

const PROXY_TOKEN_TTL_MS = 10 * 60 * 1000;
const IV_BYTES = 12;

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

// Lazily initialized ONLY inside a request handler (never in global scope — required by Cloudflare Workers & edge runtimes)
let lazyEphemeralSecretBytes: Uint8Array | null = null;

function getOrCreateEphemeralSecretBytes(): Uint8Array {
  if (!lazyEphemeralSecretBytes) {
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    lazyEphemeralSecretBytes = bytes;
  }
  return lazyEphemeralSecretBytes;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(input: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) return null;
  const padLen = (4 - (input.length % 4)) % 4;
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(padLen);
  try {
    const binary = atob(normalized);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

async function verifySupabaseJwtEdge(
  authorizationHeader: string | null | undefined,
  env: UniversalEdgeEnv
): Promise<{ ok: true; uid: string } | { ok: false; status: number; message: string }> {
  const raw = authorizationHeader?.trim() ?? '';
  const match = raw.match(/^Bearer\s+(.+)$/i);
  const token = match?.[1]?.trim();
  if (!token) {
    return { ok: false, status: 401, message: 'Sign in required.' };
  }

  const supabaseUrl = env.SUPABASE_URL?.trim().replace(/\/+$/, '');
  const apiKey = env.SUPABASE_SERVICE_ROLE_KEY?.trim() || env.SUPABASE_ANON_KEY?.trim();
  if (!supabaseUrl || !apiKey) {
    return {
      ok: false,
      status: 503,
      message: 'Supabase authentication is not configured on this edge worker.',
    };
  }

  try {
    const resp = await fetch(`${supabaseUrl}/auth/v1/user`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        apikey: apiKey,
      },
    });
    if (!resp.ok) {
      return { ok: false, status: 401, message: 'Invalid or expired session token.' };
    }
    const user = (await resp.json()) as { id?: string };
    if (!user?.id) {
      return { ok: false, status: 401, message: 'Invalid session user.' };
    }
    return { ok: true, uid: user.id };
  } catch {
    return { ok: false, status: 401, message: 'Unable to verify session token.' };
  }
}

async function importAesGcmKey(env: UniversalEdgeEnv): Promise<CryptoKey> {
  const secretRaw = env.MEDIA_SIGNING_SECRET?.trim();
  let keyMaterial: ArrayBuffer | Uint8Array;

  if (secretRaw && secretRaw.length >= 16) {
    keyMaterial = await crypto.subtle.digest(
      'SHA-256',
      TEXT_ENCODER.encode(`dhruv-tales:media-proxy:v1:${secretRaw}`)
    );
  } else {
    const { creds: saCreds } = await resolveDriveServiceAccountCredsAsync(env);
    if (saCreds) {
      keyMaterial = await crypto.subtle.digest(
        'SHA-256',
        TEXT_ENCODER.encode(
          `dhruv-tales:media-proxy-sa:v1:${saCreds.clientEmail}:${saCreds.privateKey}`
        )
      );
    } else {
      keyMaterial = getOrCreateEphemeralSecretBytes();
    }
  }

  const rawBuffer =
    keyMaterial instanceof Uint8Array
      ? keyMaterial.buffer.slice(
          keyMaterial.byteOffset,
          keyMaterial.byteOffset + keyMaterial.byteLength
        )
      : keyMaterial;

  return crypto.subtle.importKey('raw', rawBuffer as ArrayBuffer, { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt',
  ]);
}

export async function signEdgeProxyToken(
  payload: EdgeProxyPayload,
  env: UniversalEdgeEnv
): Promise<string> {
  const key = await importAesGcmKey(env);
  const iv = new Uint8Array(IV_BYTES);
  crypto.getRandomValues(iv);
  const ciphertextBuf = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    TEXT_ENCODER.encode(JSON.stringify(payload))
  );
  const ciphertext = new Uint8Array(ciphertextBuf);
  const packed = new Uint8Array(IV_BYTES + ciphertext.length);
  packed.set(iv, 0);
  packed.set(ciphertext, IV_BYTES);
  return `v1.${toBase64Url(packed)}`;
}

export async function verifyEdgeProxyToken(
  token: string | null,
  env: UniversalEdgeEnv
): Promise<
  | { valid: true; payload: EdgeProxyPayload }
  | { valid: false; code: 'invalid_token' | 'expired_token'; message: string }
> {
  if (!token) {
    return { valid: false, code: 'invalid_token', message: 'Missing media stream token.' };
  }
  const parts = token.split('.');
  if (parts.length !== 2 || parts[0] !== 'v1') {
    return { valid: false, code: 'invalid_token', message: 'Malformed media stream token.' };
  }
  const packed = fromBase64Url(parts[1]);
  if (!packed || packed.length <= IV_BYTES + 16) {
    return { valid: false, code: 'invalid_token', message: 'Invalid media token payload.' };
  }

  const iv = packed.slice(0, IV_BYTES);
  const ciphertext = packed.slice(IV_BYTES);

  let plaintextBuf: ArrayBuffer;
  try {
    const key = await importAesGcmKey(env);
    plaintextBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
  } catch {
    return {
      valid: false,
      code: 'invalid_token',
      message: 'Media stream token verification failed.',
    };
  }

  try {
    const parsed = JSON.parse(TEXT_DECODER.decode(plaintextBuf)) as Partial<EdgeProxyPayload>;
    if (
      (parsed.kind !== 'drive' && parsed.kind !== 'url') ||
      typeof parsed.target !== 'string' ||
      !parsed.target.trim() ||
      (parsed.format !== 'audio' && parsed.format !== 'video') ||
      typeof parsed.exp !== 'number'
    ) {
      return { valid: false, code: 'invalid_token', message: 'Incomplete token payload.' };
    }
    if (Date.now() > parsed.exp) {
      return { valid: false, code: 'expired_token', message: 'Media stream session expired.' };
    }
    return {
      valid: true,
      payload: {
        kind: parsed.kind,
        target: parsed.target.trim(),
        format: parsed.format,
        exp: parsed.exp,
      },
    };
  } catch {
    return { valid: false, code: 'invalid_token', message: 'Corrupt token payload.' };
  }
}

function parseAllowedOrigins(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

function buildCorsHeaders(request: Request, env: UniversalEdgeEnv): Record<string, string> {
  const origin = request.headers.get('origin')?.trim();
  if (!origin) return {};

  const allowed = parseAllowedOrigins(env.ALLOWED_ORIGINS);
  const requestOrigin = new URL(request.url).origin;
  const isAllowed = origin === requestOrigin || allowed.includes(origin);

  if (!isAllowed) {
    return { Vary: 'Origin' };
  }

  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Methods': 'GET, POST, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, Range, X-Session-Id',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
    Vary: 'Origin',
  };
}

function jsonResponse(
  body: unknown,
  status: number,
  corsHeaders: Record<string, string>
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      ...corsHeaders,
    },
  });
}

async function fetchUpstreamSafe(
  initialUrl: string,
  rangeHeader: string | null,
  method: 'GET' | 'HEAD',
  driveFileId?: string
): Promise<Response> {
  let currentUrl = initialUrl;
  let confirmTried = false;

  for (let hop = 0; hop < 6; hop += 1) {
    const safeCheck = isSafePublicMediaUrl(currentUrl);
    if (!safeCheck.ok) {
      throw new Error('Blocked unsafe upstream redirect.');
    }

    const headers = new Headers({
      'User-Agent': 'Mozilla/5.0 (compatible; DhruvTalesMediaProxy/1.0)',
      Accept: '*/*',
    });
    if (rangeHeader) {
      headers.set('Range', rangeHeader);
    }

    const upstream = await fetch(safeCheck.url, {
      method,
      headers,
      redirect: 'manual',
    });

    if (upstream.status >= 300 && upstream.status < 400) {
      const location = upstream.headers.get('location');
      if (!location) return upstream;
      currentUrl = new URL(location, safeCheck.url).toString();
      continue;
    }

    const ct = (upstream.headers.get('content-type') ?? '').toLowerCase();
    if (driveFileId && !confirmTried && method === 'GET' && ct.includes('text/html')) {
      confirmTried = true;
      const html = await upstream.text();
      const confirmUrl = parseDriveConfirmFormUrl(html, driveFileId);
      if (confirmUrl) {
        currentUrl = confirmUrl;
        continue;
      }
    }

    return upstream;
  }

  throw new Error('Too many redirects while streaming media.');
}

async function handleDriveResolvePath(
  request: Request,
  env: UniversalEdgeEnv,
  cors: Record<string, string>
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse(
      { code: 'method_not_allowed', error: 'Use POST /api/drive/resolve-path.' },
      405,
      cors
    );
  }

  const authCheck = await verifySupabaseJwtEdge(request.headers.get('authorization'), env);
  if (!authCheck.ok) {
    return jsonResponse({ code: 'unauthenticated', error: authCheck.message }, authCheck.status, cors);
  }

  let body: { path?: unknown; fileId?: unknown; slot?: unknown };
  try {
    body = (await request.json()) as { path?: unknown; fileId?: unknown; slot?: unknown };
  } catch {
    return jsonResponse({ code: 'invalid_body', error: 'Invalid JSON request body.' }, 400, cors);
  }

  const rawPath = typeof body.path === 'string' ? body.path.trim() : '';
  const rawFileId = typeof body.fileId === 'string' ? body.fileId.trim() : '';
  const slot: 'audio' | 'video' | 'any' =
    body.slot === 'video' ? 'video' : body.slot === 'audio' ? 'audio' : 'any';

  if (!rawPath && !rawFileId) {
    return jsonResponse(
      {
        code: 'invalid_path',
        error: 'Provide a Google Drive file path (for example: Trinetra/EP_1.wav).',
      },
      400,
      cors
    );
  }

  try {
    const expiresAt = Date.now() + PROXY_TOKEN_TTL_MS;

    if (rawFileId && !rawPath) {
      if (!isValidDriveFileId(rawFileId)) {
        return jsonResponse({ code: 'invalid_drive_id', error: 'Invalid Google Drive file ID.' }, 400, cors);
      }
      const meta = await getDriveFileMetadataWithServiceAccount(rawFileId, env);
      if (!meta.mediaKind) {
        return jsonResponse(
          { code: 'not_media_file', error: `"${meta.name}" is not a supported audio or video file.` },
          400,
          cors
        );
      }
      const streamFormat = slot === 'video' ? 'video' : meta.mediaKind;
      const token = await signEdgeProxyToken(
        { kind: 'drive', target: meta.id, format: streamFormat, exp: expiresAt },
        env
      );
      return jsonResponse(
        {
          fileId: meta.id,
          name: meta.name,
          normalizedPath: meta.name,
          mimeType: meta.mimeType,
          mediaKind: meta.mediaKind,
          sizeBytes: meta.sizeBytes,
          durationSec: meta.durationSec,
          width: meta.width,
          height: meta.height,
          previewProxyUrl: `/api/media/proxy?token=${encodeURIComponent(token)}`,
          expiresAt,
        },
        200,
        cors
      );
    }

    const resolved = await resolveDriveFileByPath(rawPath, slot, env);
    const streamFormat = slot === 'video' ? 'video' : resolved.mediaKind;
    const token = await signEdgeProxyToken(
      { kind: 'drive', target: resolved.fileId, format: streamFormat, exp: expiresAt },
      env
    );

    return jsonResponse(
      {
        ...resolved,
        previewProxyUrl: `/api/media/proxy?token=${encodeURIComponent(token)}`,
        expiresAt,
      },
      200,
      cors
    );
  } catch (err) {
    if (err instanceof DriveServiceAccountError) {
      return jsonResponse({ code: err.code, error: err.message }, err.status, cors);
    }
    return jsonResponse(
      { code: 'drive_api_error', error: 'Unable to locate this file in Google Drive right now.' },
      502,
      cors
    );
  }
}

async function handleDriveBrowse(
  request: Request,
  url: URL,
  env: UniversalEdgeEnv,
  cors: Record<string, string>
): Promise<Response> {
  if (request.method !== 'GET') {
    return jsonResponse({ code: 'method_not_allowed', error: 'Use GET /api/drive/browse.' }, 405, cors);
  }

  const authCheck = await verifySupabaseJwtEdge(request.headers.get('authorization'), env);
  if (!authCheck.ok) {
    return jsonResponse({ code: 'unauthenticated', error: authCheck.message }, authCheck.status, cors);
  }

  try {
    const result = await browseDriveFolder(url.searchParams.get('path') ?? '', env);
    return jsonResponse(result, 200, cors);
  } catch (err) {
    if (err instanceof DriveServiceAccountError) {
      return jsonResponse({ code: err.code, error: err.message }, err.status, cors);
    }
    return jsonResponse(
      { code: 'drive_api_error', error: 'Unable to list files from your Google Drive folder right now.' },
      502,
      cors
    );
  }
}

async function handleProxyToken(
  request: Request,
  env: UniversalEdgeEnv,
  cors: Record<string, string>
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse(
      { code: 'method_not_allowed', error: 'Use POST /api/media/proxy-token.' },
      405,
      cors
    );
  }

  let body: { mediaId?: unknown; format?: unknown };
  try {
    body = (await request.json()) as { mediaId?: unknown; format?: unknown };
  } catch {
    return jsonResponse({ code: 'invalid_body', error: 'Invalid JSON request body.' }, 400, cors);
  }

  const rawMediaId = typeof body.mediaId === 'string' ? body.mediaId.trim() : '';
  const format = body.format === 'video' ? 'video' : body.format === 'audio' ? 'audio' : null;
  if (!rawMediaId || !format) {
    return jsonResponse(
      { code: 'invalid_request', error: 'Provide valid mediaId and format ("audio" or "video").' },
      400,
      cors
    );
  }

  const expiresAt = Date.now() + PROXY_TOKEN_TTL_MS;
  const driveId = extractDriveIdStrict(rawMediaId);
  if (driveId) {
    const token = await signEdgeProxyToken(
      { kind: 'drive', target: driveId, format, exp: expiresAt },
      env
    );
    return jsonResponse(
      {
        url: `/api/media/proxy?token=${encodeURIComponent(token)}`,
        expiresAt,
        format,
        mimeType: format === 'video' ? 'video/mp4' : 'audio/mpeg',
      },
      200,
      cors
    );
  }

  const normalized = normalizeUpstreamMediaUrl(rawMediaId);
  const safeCheck = isSafePublicMediaUrl(normalized);
  if (!safeCheck.ok) {
    return jsonResponse({ code: 'invalid_media_url', error: safeCheck.reason }, 400, cors);
  }

  const token = await signEdgeProxyToken(
    { kind: 'url', target: safeCheck.url, format, exp: expiresAt },
    env
  );
  return jsonResponse(
    {
      url: `/api/media/proxy?token=${encodeURIComponent(token)}`,
      expiresAt,
      format,
      mimeType: sanitizeMediaContentType(null, format, safeCheck.url),
    },
    200,
    cors
  );
}

async function handleProxyStream(
  request: Request,
  url: URL,
  env: UniversalEdgeEnv,
  cors: Record<string, string>
): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return jsonResponse({ code: 'method_not_allowed', error: 'Use GET /api/media/proxy.' }, 405, cors);
  }

  const allowedOrigins = parseAllowedOrigins(env.ALLOWED_ORIGINS);

  if (
    isDirectBrowserDownloadRequest({
      secFetchDest: request.headers.get('sec-fetch-dest') ?? undefined,
      secFetchMode: request.headers.get('sec-fetch-mode') ?? undefined,
      referer: request.headers.get('referer') ?? undefined,
      host: request.headers.get('host') ?? url.host,
      forwardedHost: request.headers.get('x-forwarded-host') ?? undefined,
      allowedOrigins,
    })
  ) {
    return jsonResponse(
      {
        code: 'direct_download_blocked',
        error: 'Direct download or external embedding is disabled for protected media.',
      },
      403,
      cors
    );
  }

  const verification = await verifyEdgeProxyToken(url.searchParams.get('token'), env);
  if (!verification.valid) {
    return jsonResponse({ code: verification.code, error: verification.message }, 401, cors);
  }

  const { kind, target, format } = verification.payload;
  const rangeHeader = validateRangeHeader(request.headers.get('range') ?? undefined);
  const method = request.method === 'HEAD' ? 'HEAD' : 'GET';

  let upstreamUrl = '';
  let driveFileId: string | undefined;
  if (kind === 'drive') {
    if (!isValidDriveFileId(target)) {
      return jsonResponse({ code: 'invalid_drive_id', error: 'Invalid Drive file ID.' }, 400, cors);
    }
    driveFileId = target;
    upstreamUrl = buildDriveDownloadUrl(target);
  } else {
    const safeCheck = isSafePublicMediaUrl(target);
    if (!safeCheck.ok) {
      return jsonResponse({ code: 'invalid_media_url', error: safeCheck.reason }, 400, cors);
    }
    upstreamUrl = safeCheck.url;
  }

  try {
    let upstream: Response;
    if (driveFileId && (await isDriveServiceAccountConfiguredAsync(env))) {
      upstream = await fetchDriveStreamWithServiceAccount(driveFileId, rangeHeader, method, env);
    } else {
      upstream = await fetchUpstreamSafe(upstreamUrl, rangeHeader, method, driveFileId);
    }

    const upstreamCt = (upstream.headers.get('content-type') ?? '').toLowerCase();

    if (!upstream.ok && upstream.status !== 206) {
      return jsonResponse(
        {
          code: 'upstream_media_error',
          error: driveFileId
            ? 'Unable to load media from Google Drive. Verify the folder is shared with your Service Account as Viewer.'
            : 'Unable to load media from source.',
        },
        upstream.status === 404 ? 404 : upstream.status === 403 ? 403 : 502,
        cors
      );
    }

    if (upstreamCt.includes('text/html') || upstreamCt.includes('application/json')) {
      return jsonResponse(
        {
          code: 'not_media_file',
          error:
            'The Google Drive file could not be read as audio or video. Check Service Account sharing permissions.',
        },
        502,
        cors
      );
    }

    const outHeaders = new Headers({
      'Content-Type': sanitizeMediaContentType(upstreamCt, format, target),
      'Content-Disposition': 'inline',
      'Accept-Ranges': upstream.headers.get('accept-ranges') || 'bytes',
      'Cache-Control': 'private, no-store, no-transform',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex, nofollow',
      ...cors,
    });

    const contentLength = upstream.headers.get('content-length');
    const contentRange = upstream.headers.get('content-range');
    if (contentLength) outHeaders.set('Content-Length', contentLength);
    if (contentRange) outHeaders.set('Content-Range', contentRange);

    return new Response(method === 'HEAD' ? null : upstream.body, {
      status: upstream.status === 206 ? 206 : 200,
      headers: outHeaders,
    });
  } catch (err) {
    if (err instanceof DriveServiceAccountError) {
      return jsonResponse({ code: err.code, error: err.message }, err.status, cors);
    }
    return jsonResponse(
      { code: 'proxy_stream_error', error: 'Unable to stream this media file right now.' },
      502,
      cors
    );
  }
}

async function handleCreateOrder(
  request: Request,
  env: UniversalEdgeEnv,
  cors: Record<string, string>
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse(
      { code: 'method_not_allowed', error: 'Use POST /api/create-order.' },
      405,
      cors
    );
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return jsonResponse({ code: 'invalid_body', error: 'Invalid JSON request body.' }, 400, cors);
  }

  try {
    const packageId = typeof body.packageId === 'string' ? body.packageId.trim() : '';
    let amountPaise: unknown = body.amount;
    let receipt: unknown = body.receipt;
    const notes: Record<string, string> = {};

    if (packageId) {
      const { DEFAULT_COIN_PACKAGES } = await import('./defaultCoinPackages.js');
      const pkg = DEFAULT_COIN_PACKAGES.find((p) => p.id === packageId && p.active);
      if (pkg) {
        amountPaise = Math.round(pkg.priceInr * 100);
        if (!receipt) {
          receipt = `star_${pkg.id}_${String(Date.now()).slice(-6)}`;
        }
        notes.packageId = pkg.id;
        notes.packageName = pkg.name;
      }
    }

    const order = await createRazorpayOrder(
      {
        amount: amountPaise,
        currency: body.currency ?? 'INR',
        receipt,
        notes,
      },
      env
    );
    return jsonResponse(order, 200, cors);
  } catch (err) {
    if (err instanceof RazorpayApiError) {
      return jsonResponse({ code: err.code, error: err.message }, err.status, cors);
    }
    return jsonResponse(
      { code: 'razorpay_api_error', error: 'Unable to create Razorpay order right now.' },
      500,
      cors
    );
  }
}

async function handleVerifyPayment(
  request: Request,
  env: UniversalEdgeEnv,
  cors: Record<string, string>
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse(
      { code: 'method_not_allowed', error: 'Use POST /api/verify-payment.' },
      405,
      cors
    );
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return jsonResponse(
      { verified: false, code: 'invalid_body', error: 'Invalid JSON request body.' },
      400,
      cors
    );
  }

  try {
    const result = await verifyRazorpayPaymentSignature(
      {
        razorpay_order_id: body.razorpay_order_id,
        razorpay_payment_id: body.razorpay_payment_id,
        razorpay_signature: body.razorpay_signature,
      },
      env
    );
    return jsonResponse({ ...result, provider: 'razorpay' }, 200, cors);
  } catch (err) {
    if (err instanceof RazorpayApiError) {
      return jsonResponse(
        { verified: false, code: err.code, error: err.message },
        err.status,
        cors
      );
    }
    return jsonResponse(
      {
        verified: false,
        code: 'verification_error',
        error: 'Unable to verify payment signature right now.',
      },
      500,
      cors
    );
  }
}

/**
 * Runtime-agnostic Web Fetch API router for Dhruv Tales edge & serverless hosts
 * (Cloudflare Workers, Netlify Functions v2, Deno Deploy, Bun, Fastly, etc.).
 * Returns null for non-API routes so static asset bindings can serve the SPA.
 */
export async function handleUniversalEdgeApiRequest(
  request: Request,
  env: UniversalEdgeEnv,
  serviceName = 'dhruv-tales-edge'
): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';

  if (path !== '/api' && !path.startsWith('/api/')) {
    return null;
  }

  const cors = buildCorsHeaders(request, env);

  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: cors,
    });
  }

  if (path === '/api/create-order') {
    return handleCreateOrder(request, env, cors);
  }
  if (path === '/api/verify-payment') {
    return handleVerifyPayment(request, env, cors);
  }
  if (path === '/api/drive/resolve-path') {
    return handleDriveResolvePath(request, env, cors);
  }
  if (path === '/api/drive/browse') {
    return handleDriveBrowse(request, url, env, cors);
  }
  if (path === '/api/media/proxy-token') {
    return handleProxyToken(request, env, cors);
  }
  if (path === '/api/media/proxy') {
    return handleProxyStream(request, url, env, cors);
  }
  if (path === '/api/health') {
    const [{ diagnostic }, razorpayConfigured] = await Promise.all([
      resolveDriveServiceAccountCredsAsync(env),
      isRazorpayConfigured(env),
    ]);
    return jsonResponse(
      {
        ok: true,
        service: serviceName,
        proxy: true,
        supabaseConfigured: Boolean(
          env.SUPABASE_URL?.trim() &&
            (env.SUPABASE_SERVICE_ROLE_KEY?.trim() || env.SUPABASE_ANON_KEY?.trim())
        ),
        driveConfigured: diagnostic.configured,
        driveServiceAccountConfigured: diagnostic.configured,
        driveStatus: diagnostic.status,
        runtimeBindingsCount: diagnostic.runtimeBindingsCount ?? 0,
        razorpayConfigured,
      },
      200,
      cors
    );
  }

  return jsonResponse({ code: 'not_found', error: `API route "${path}" not found.` }, 404, cors);
}
