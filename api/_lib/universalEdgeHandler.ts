import {
  browseDriveFolder,
  DriveServiceAccountError,
  fetchDriveStreamWithServiceAccount,
  getDriveFileMetadataWithServiceAccount,
  isDriveServiceAccountConfiguredAsync,
  resolveDriveFileByPath,
  resolveDriveServiceAccountCredsAsync,
  type DriveServiceAccountEnv,
  type SecretBindingValue,
} from './driveServiceAccount.js';
import {
  isValidId,
  mapCoinPackageRow,
  mapEconomySettingsRow,
  mapProfileRow,
  mapTransactionRow,
  mapUnlockRow,
  mapWalletRow,
  sanitizeDeviceInfo,
  type DbRow,
} from './dbMappers.js';
import {
  DEFAULT_COIN_PACKAGES,
  type CoinCheckoutReceipt,
} from './defaultCoinPackages.js';
import {
  createRazorpayOrder,
  isRazorpayConfigured,
  RazorpayApiError,
  verifyRazorpayOrderMatchesPackage,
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
  MEDIA_SIGNING_SECRET?: SecretBindingValue;
  ALLOWED_ORIGINS?: string;
  SUPABASE_URL?: SecretBindingValue;
  VITE_SUPABASE_URL?: SecretBindingValue;
  SUPABASE_ANON_KEY?: SecretBindingValue;
  VITE_SUPABASE_ANON_KEY?: SecretBindingValue;
  SUPABASE_SERVICE_ROLE_KEY?: SecretBindingValue;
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

async function resolveEdgeSecret(val: SecretBindingValue): Promise<string> {
  if (typeof val === 'string') return val.trim();
  if (val && typeof val === 'object' && 'get' in val && typeof val.get === 'function') {
    try {
      const resolved = await val.get();
      return typeof resolved === 'string' ? resolved.trim() : '';
    } catch {
      return '';
    }
  }
  return '';
}

async function resolveEdgeSupabaseConfig(env: UniversalEdgeEnv): Promise<{
  url: string;
  serviceRoleKey: string;
  anonKey: string;
}> {
  const [urlPrimary, urlFallback, serviceRoleKey, anonPrimary, anonFallback] = await Promise.all([
    resolveEdgeSecret(env.SUPABASE_URL),
    resolveEdgeSecret(env.VITE_SUPABASE_URL),
    resolveEdgeSecret(env.SUPABASE_SERVICE_ROLE_KEY),
    resolveEdgeSecret(env.SUPABASE_ANON_KEY),
    resolveEdgeSecret(env.VITE_SUPABASE_ANON_KEY),
  ]);
  return {
    url: (urlPrimary || urlFallback).replace(/\/+$/, ''),
    serviceRoleKey,
    anonKey: anonPrimary || anonFallback,
  };
}

function supabaseServiceHeaders(serviceRoleKey: string, extra?: Record<string, string>): Record<string, string> {
  return {
    apikey: serviceRoleKey,
    Authorization: `Bearer ${serviceRoleKey}`,
    Accept: 'application/json',
    ...extra,
  };
}

async function verifySupabaseJwtEdge(
  authorizationHeader: string | null | undefined,
  env: UniversalEdgeEnv,
  options: { requireServiceRole?: boolean } = {}
): Promise<
  | {
      ok: true;
      uid: string;
      email: string;
      profile: ReturnType<typeof mapProfileRow> | null;
      supabaseUrl: string;
      serviceRoleKey: string;
    }
  | { ok: false; status: number; code: string; message: string; banReason?: string | null }
> {
  const raw = authorizationHeader?.trim() ?? '';
  const match = raw.match(/^Bearer\s+(.+)$/i);
  const token = match?.[1]?.trim();
  if (!token) {
    return { ok: false, status: 401, code: 'missing_auth', message: 'Sign in required.' };
  }

  const cfg = await resolveEdgeSupabaseConfig(env);
  const authApiKey = cfg.serviceRoleKey || cfg.anonKey;
  if (!cfg.url || !authApiKey) {
    return {
      ok: false,
      status: 503,
      code: 'server_not_configured',
      message: 'Supabase authentication is not configured on this edge worker.',
    };
  }
  if (options.requireServiceRole && !cfg.serviceRoleKey) {
    return {
      ok: false,
      status: 503,
      code: 'server_not_configured',
      message:
        'SUPABASE_SERVICE_ROLE_KEY is not configured on this server. Add SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in your Worker Settings -> Variables and Secrets and redeploy.',
    };
  }

  let user: { id?: string; email?: string | null };
  try {
    const resp = await fetch(`${cfg.url}/auth/v1/user`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        apikey: authApiKey,
      },
    });
    if (!resp.ok) {
      return {
        ok: false,
        status: 401,
        code: 'invalid_auth_token',
        message: 'Invalid or expired session token. Please sign in again.',
      };
    }
    user = (await resp.json()) as { id?: string; email?: string | null };
    if (!user?.id) {
      return {
        ok: false,
        status: 401,
        code: 'invalid_auth_token',
        message: 'Invalid session user.',
      };
    }
  } catch {
    return {
      ok: false,
      status: 401,
      code: 'invalid_auth_token',
      message: 'Unable to verify session token.',
    };
  }

  let profile: ReturnType<typeof mapProfileRow> | null = null;
  if (cfg.serviceRoleKey) {
    try {
      const [profileResp, sessionResp] = await Promise.all([
        fetch(
          `${cfg.url}/rest/v1/profiles?id=eq.${encodeURIComponent(user.id)}&select=*&limit=1`,
          { method: 'GET', headers: supabaseServiceHeaders(cfg.serviceRoleKey) }
        ),
        fetch(
          `${cfg.url}/rest/v1/sessions?user_id=eq.${encodeURIComponent(user.id)}&select=*&limit=1`,
          { method: 'GET', headers: supabaseServiceHeaders(cfg.serviceRoleKey) }
        ),
      ]);
      const profileRows = profileResp.ok ? ((await profileResp.json()) as DbRow[]) : [];
      const sessionRows = sessionResp.ok ? ((await sessionResp.json()) as DbRow[]) : [];
      if (Array.isArray(profileRows) && profileRows[0]) {
        profile = mapProfileRow(profileRows[0], sessionRows[0] ?? null);
        if (profile.banned || profile.isDisabled) {
          return {
            ok: false,
            status: 403,
            code: 'account_banned',
            message:
              profile.banReason ||
              'Your account has been suspended. Please contact support.',
            banReason: profile.banReason ?? null,
          };
        }
      }
    } catch {
      // Proceed if profile lookup transiently failed; RPCs still enforce DB constraints
    }
  }

  return {
    ok: true,
    uid: user.id,
    email: typeof user.email === 'string' ? user.email : '',
    profile,
    supabaseUrl: cfg.url,
    serviceRoleKey: cfg.serviceRoleKey,
  };
}

async function importAesGcmKey(env: UniversalEdgeEnv): Promise<CryptoKey> {
  const secretRaw = await resolveEdgeSecret(env.MEDIA_SIGNING_SECRET);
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

async function lookupEdgeCoinPackage(
  packageId: string,
  env: UniversalEdgeEnv
) {
  let pkg = DEFAULT_COIN_PACKAGES.find((p) => p.id === packageId && p.active) ?? null;
  const cfg = await resolveEdgeSupabaseConfig(env);
  if (cfg.url && cfg.serviceRoleKey) {
    try {
      const resp = await fetch(
        `${cfg.url}/rest/v1/coin_packages?id=eq.${encodeURIComponent(packageId)}&select=*&limit=1`,
        { method: 'GET', headers: supabaseServiceHeaders(cfg.serviceRoleKey) }
      );
      if (resp.ok) {
        const rows = (await resp.json()) as DbRow[];
        if (Array.isArray(rows) && rows[0]) {
          const dbPkg = mapCoinPackageRow(rows[0]);
          pkg = dbPkg.active ? dbPkg : null;
        }
      }
    } catch {
      // Fall back to default package catalog if database lookup fails
    }
  }
  return pkg;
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
      if (!isValidId(packageId)) {
        return jsonResponse({ code: 'invalid_package', error: 'Invalid Star package ID.' }, 400, cors);
      }
      const pkg = await lookupEdgeCoinPackage(packageId, env);
      if (!pkg) {
        return jsonResponse(
          { code: 'package_unavailable', error: 'This Star package is no longer available.' },
          404,
          cors
        );
      }
      amountPaise = Math.round(pkg.priceInr * 100);
      if (!receipt) {
        receipt = `star_${pkg.id}_${String(Date.now()).slice(-6)}`;
      }
      notes.packageId = pkg.id;
      notes.packageName = pkg.name;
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
      { verified: false, credited: false, code: 'invalid_body', error: 'Invalid JSON request body.' },
      400,
      cors
    );
  }

  let verifiedPaymentId = '';
  let verifiedOrderId = '';

  try {
    const verification = await verifyRazorpayPaymentSignature(
      {
        razorpay_order_id: body.razorpay_order_id,
        razorpay_payment_id: body.razorpay_payment_id,
        razorpay_signature: body.razorpay_signature,
      },
      env
    );
    verifiedPaymentId = verification.payment_id;
    verifiedOrderId = verification.order_id;

    const packageId = typeof body.packageId === 'string' ? body.packageId.trim() : '';

    if (packageId) {
      if (!isValidId(packageId)) {
        return jsonResponse(
          {
            verified: true,
            credited: false,
            order_id: verification.order_id,
            payment_id: verification.payment_id,
            code: 'invalid_package',
            error: `Payment ${verification.payment_id} was verified, but the Star package ID is invalid. Contact support with your payment ID.`,
          },
          400,
          cors
        );
      }

      const authCheck = await verifySupabaseJwtEdge(
        request.headers.get('authorization'),
        env,
        { requireServiceRole: true }
      );
      if (!authCheck.ok) {
        return jsonResponse(
          {
            verified: true,
            credited: false,
            order_id: verification.order_id,
            payment_id: verification.payment_id,
            code: authCheck.code,
            error:
              authCheck.code === 'server_not_configured'
                ? `Payment ${verification.payment_id} was verified, but SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are not set on the server to credit Stars.`
                : `Payment ${verification.payment_id} was verified, but your session could not be authenticated (${authCheck.message}). Contact support with payment ID ${verification.payment_id}.`,
          },
          authCheck.status,
          cors
        );
      }

      const coinPackage = await lookupEdgeCoinPackage(packageId, env);
      if (!coinPackage) {
        return jsonResponse(
          {
            verified: true,
            credited: false,
            order_id: verification.order_id,
            payment_id: verification.payment_id,
            code: 'package_unavailable',
            error: `Payment ${verification.payment_id} succeeded, but Star pack "${packageId}" is no longer active. Contact support with your payment ID.`,
          },
          404,
          cors
        );
      }

      await verifyRazorpayOrderMatchesPackage(
        {
          orderId: verification.order_id,
          expectedAmountPaise: Math.round(coinPackage.priceInr * 100),
          expectedPackageId: coinPackage.id,
        },
        env
      );

      const totalStars = coinPackage.coins + coinPackage.bonusCoins;
      const rpcResp = await fetch(`${authCheck.supabaseUrl}/rest/v1/rpc/credit_stars`, {
        method: 'POST',
        headers: supabaseServiceHeaders(authCheck.serviceRoleKey, {
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify({
          p_user: authCheck.uid,
          p_stars: totalStars,
          p_amount_inr: coinPackage.priceInr,
          p_order_id: verification.order_id,
          p_payment_id: verification.payment_id,
          p_note: `Razorpay payment ${verification.payment_id}: ${coinPackage.name}`,
        }),
      });

      let rpcPayload: Record<string, unknown> | null = null;
      try {
        rpcPayload = (await rpcResp.json()) as Record<string, unknown>;
      } catch {
        rpcPayload = null;
      }

      if (!rpcResp.ok || !rpcPayload || typeof rpcPayload !== 'object' || !rpcPayload.wallet) {
        const rawErr =
          (rpcPayload && typeof rpcPayload.message === 'string' && rpcPayload.message) ||
          (rpcPayload && typeof rpcPayload.error === 'string' && rpcPayload.error) ||
          `HTTP ${rpcResp.status}`;
        const missingFn =
          rawErr.toLowerCase().includes('could not find the function') ||
          rawErr.toLowerCase().includes('does not exist');
        return jsonResponse(
          {
            verified: true,
            credited: false,
            order_id: verification.order_id,
            payment_id: verification.payment_id,
            code: 'credit_failed',
            error: missingFn
              ? `Payment ${verification.payment_id} was verified, but Supabase function public.credit_stars is missing. Run supabase/schema.sql in Supabase SQL Editor and contact support with payment ID ${verification.payment_id}.`
              : `Payment ${verification.payment_id} was verified, but crediting Stars failed (${rawErr}). Contact support with payment ID ${verification.payment_id}.`,
          },
          500,
          cors
        );
      }

      const alreadyProcessed = rpcPayload.status === 'already_processed';
      const nowMs = Date.now();
      const receipt: CoinCheckoutReceipt = {
        provider: 'razorpay',
        receiptId: verification.payment_id,
        packageId: coinPackage.id,
        packageName: coinPackage.name,
        baseCoins: coinPackage.coins,
        bonusCoins: coinPackage.bonusCoins,
        coinsCredited: totalStars,
        totalCoins: totalStars,
        priceInr: coinPackage.priceInr,
        isSimulated: false,
        completedAt: nowMs,
        message: alreadyProcessed
          ? `Payment ${verification.payment_id} was already credited to your wallet.`
          : `Payment verified via Razorpay — added ${totalStars} Stars.`,
      };

      const tx = rpcPayload.transaction ?? null;
      return jsonResponse(
        {
          verified: true,
          credited: true,
          alreadyProcessed,
          order_id: verification.order_id,
          payment_id: verification.payment_id,
          wallet: rpcPayload.wallet,
          transaction: tx,
          transactions: tx ? [tx] : [],
          receipt,
          provider: 'razorpay',
          mode: 'server',
        },
        200,
        cors
      );
    }

    return jsonResponse({ ...verification, provider: 'razorpay' }, 200, cors);
  } catch (err) {
    if (err instanceof RazorpayApiError) {
      return jsonResponse(
        {
          verified: false,
          credited: false,
          ...(verifiedOrderId ? { order_id: verifiedOrderId } : {}),
          ...(verifiedPaymentId ? { payment_id: verifiedPaymentId } : {}),
          code: err.code,
          error: err.message,
        },
        err.status,
        cors
      );
    }
    return jsonResponse(
      {
        verified: Boolean(verifiedPaymentId),
        credited: false,
        ...(verifiedOrderId ? { order_id: verifiedOrderId } : {}),
        ...(verifiedPaymentId ? { payment_id: verifiedPaymentId } : {}),
        code: 'verification_error',
        error: verifiedPaymentId
          ? `Payment ${verifiedPaymentId} was verified, but crediting Stars failed unexpectedly. Contact support with payment ID ${verifiedPaymentId}.`
          : 'Unable to verify payment signature right now.',
      },
      500,
      cors
    );
  }
}

async function handleCoinsWalletEdge(
  request: Request,
  env: UniversalEdgeEnv,
  cors: Record<string, string>
): Promise<Response> {
  if (request.method !== 'GET') {
    return jsonResponse({ code: 'method_not_allowed', error: 'Use GET /api/coins/wallet.' }, 405, cors);
  }

  const authCheck = await verifySupabaseJwtEdge(request.headers.get('authorization'), env, {
    requireServiceRole: true,
  });
  if (!authCheck.ok) {
    return jsonResponse(
      {
        code: authCheck.code,
        error: authCheck.message,
        ...(authCheck.banReason ? { banReason: authCheck.banReason } : {}),
      },
      authCheck.status,
      cors
    );
  }

  const { supabaseUrl, serviceRoleKey, uid } = authCheck;
  const headers = supabaseServiceHeaders(serviceRoleKey);
  const encUid = encodeURIComponent(uid);

  try {
    const [walletResp, txResp, unlocksResp, pkgResp, ecoResp] = await Promise.all([
      fetch(`${supabaseUrl}/rest/v1/wallets?user_id=eq.${encUid}&select=*&limit=1`, { headers }),
      fetch(
        `${supabaseUrl}/rest/v1/transactions?user_id=eq.${encUid}&select=*&order=created_at.desc&limit=200`,
        { headers }
      ),
      fetch(
        `${supabaseUrl}/rest/v1/unlocks?user_id=eq.${encUid}&select=*&order=unlocked_at.desc&limit=500`,
        { headers }
      ),
      fetch(
        `${supabaseUrl}/rest/v1/coin_packages?active=eq.true&select=*&order=sort_order.asc`,
        { headers }
      ),
      fetch(`${supabaseUrl}/rest/v1/economy_settings?id=eq.economy&select=*&limit=1`, { headers }),
    ]);

    const walletRows = walletResp.ok ? ((await walletResp.json()) as DbRow[]) : [];
    const txRows = txResp.ok ? ((await txResp.json()) as DbRow[]) : [];
    const unlockRows = unlocksResp.ok ? ((await unlocksResp.json()) as DbRow[]) : [];
    const pkgRows = pkgResp.ok ? ((await pkgResp.json()) as DbRow[]) : [];
    const ecoRows = ecoResp.ok ? ((await ecoResp.json()) as DbRow[]) : [];

    const wallet = mapWalletRow(uid, walletRows[0] ?? null);
    const transactions = (Array.isArray(txRows) ? txRows : []).map(mapTransactionRow);
    const unlocks = (Array.isArray(unlockRows) ? unlockRows : []).map(mapUnlockRow);
    const dbPackages = (Array.isArray(pkgRows) ? pkgRows : []).map(mapCoinPackageRow);
    const packages = dbPackages.length > 0 ? dbPackages : DEFAULT_COIN_PACKAGES;
    const economySettings = mapEconomySettingsRow(ecoRows[0] ?? null);

    return jsonResponse(
      { wallet, transactions, unlocks, packages, economySettings },
      200,
      cors
    );
  } catch {
    return jsonResponse(
      { code: 'internal_error', error: 'Unable to load Star wallet right now.' },
      500,
      cors
    );
  }
}

async function handleCoinsUnlockEdge(
  request: Request,
  env: UniversalEdgeEnv,
  cors: Record<string, string>
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse({ code: 'method_not_allowed', error: 'Use POST /api/coins/unlock.' }, 405, cors);
  }

  const authCheck = await verifySupabaseJwtEdge(request.headers.get('authorization'), env, {
    requireServiceRole: true,
  });
  if (!authCheck.ok) {
    return jsonResponse(
      {
        code: authCheck.code,
        error: authCheck.message,
        ...(authCheck.banReason ? { banReason: authCheck.banReason } : {}),
      },
      authCheck.status,
      cors
    );
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return jsonResponse({ code: 'invalid_body', error: 'Invalid JSON request body.' }, 400, cors);
  }

  const episodeId = typeof body.episodeId === 'string' ? body.episodeId.trim() : '';
  if (!isValidId(episodeId)) {
    return jsonResponse({ code: 'invalid_episode', error: 'Provide a valid episodeId.' }, 400, cors);
  }

  try {
    const rpcResp = await fetch(`${authCheck.supabaseUrl}/rest/v1/rpc/unlock_episode`, {
      method: 'POST',
      headers: supabaseServiceHeaders(authCheck.serviceRoleKey, {
        'Content-Type': 'application/json',
      }),
      body: JSON.stringify({
        p_user: authCheck.uid,
        p_episode: episodeId,
      }),
    });

    const result = (await rpcResp.json().catch(() => null)) as Record<string, unknown> | null;
    if (!rpcResp.ok || !result || typeof result !== 'object') {
      return jsonResponse(
        { code: 'internal_error', error: 'Unable to unlock this episode right now.' },
        500,
        cors
      );
    }

    const status = String(result.status ?? '');
    if (status === 'episode_not_found') {
      return jsonResponse({ code: 'episode_not_found', error: 'Episode not found.' }, 404, cors);
    }
    if (status === 'invalid_request') {
      return jsonResponse(
        { code: 'invalid_episode', error: String(result.error ?? 'Provide a valid episodeId.') },
        400,
        cors
      );
    }
    if (status === 'free_episode') {
      return jsonResponse(
        {
          unlocked: true,
          alreadyUnlocked: false,
          freeEpisode: true,
          effectivePrice: 0,
          wallet: result.wallet,
        },
        200,
        cors
      );
    }
    if (status === 'already_unlocked') {
      return jsonResponse(
        {
          unlocked: true,
          alreadyUnlocked: true,
          effectivePrice: result.effectivePrice,
          wallet: result.wallet,
          unlock: result.unlock,
        },
        200,
        cors
      );
    }
    if (status === 'insufficient_balance') {
      return jsonResponse(
        {
          code: 'insufficient_balance',
          error: String(result.error ?? 'Insufficient Star balance to unlock this episode.'),
          effectivePrice: result.effectivePrice,
          requiredCoins: result.effectivePrice,
          currentBalance: result.currentBalance,
          shortfall: result.shortfall,
        },
        402,
        cors
      );
    }

    return jsonResponse(
      {
        unlocked: true,
        alreadyUnlocked: false,
        effectivePrice: result.effectivePrice,
        wallet: result.wallet,
        transaction: result.transaction,
        unlock: result.unlock,
      },
      200,
      cors
    );
  } catch {
    return jsonResponse(
      { code: 'internal_error', error: 'Unable to unlock this episode right now.' },
      500,
      cors
    );
  }
}

async function handleSessionRegisterEdge(
  request: Request,
  env: UniversalEdgeEnv,
  cors: Record<string, string>
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse(
      { code: 'method_not_allowed', error: 'Use POST /api/session/register.' },
      405,
      cors
    );
  }

  const authCheck = await verifySupabaseJwtEdge(request.headers.get('authorization'), env, {
    requireServiceRole: true,
  });
  if (!authCheck.ok) {
    return jsonResponse(
      {
        code: authCheck.code,
        error: authCheck.message,
        ...(authCheck.banReason ? { banReason: authCheck.banReason } : {}),
      },
      authCheck.status,
      cors
    );
  }

  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }

  const rawSessionId =
    (typeof body.sessionId === 'string' && body.sessionId.trim()) ||
    (typeof body.deviceId === 'string' && body.deviceId.trim()) ||
    '';
  const sessionId = rawSessionId.replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 128);
  if (sessionId.length < 8) {
    return jsonResponse(
      { code: 'invalid_session', error: 'Valid sessionId (min 8 chars) is required.' },
      400,
      cors
    );
  }

  const deviceInfo = sanitizeDeviceInfo(body.deviceInfo);
  const nowIso = new Date().toISOString();

  try {
    await fetch(`${authCheck.supabaseUrl}/rest/v1/sessions?on_conflict=user_id`, {
      method: 'POST',
      headers: supabaseServiceHeaders(authCheck.serviceRoleKey, {
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates,return=minimal',
      }),
      body: JSON.stringify({
        user_id: authCheck.uid,
        session_id: sessionId,
        device_info: deviceInfo,
        updated_at: nowIso,
      }),
    });

    return jsonResponse(
      {
        ok: true,
        status: 'registered',
        sessionId,
        replacedPrevious: false,
        profile: authCheck.profile,
      },
      200,
      cors
    );
  } catch {
    return jsonResponse(
      { code: 'internal_error', error: 'Unable to register device session right now.' },
      500,
      cors
    );
  }
}

async function handleSessionLogoutEdge(
  request: Request,
  env: UniversalEdgeEnv,
  cors: Record<string, string>
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse(
      { code: 'method_not_allowed', error: 'Use POST /api/session/logout.' },
      405,
      cors
    );
  }

  const authCheck = await verifySupabaseJwtEdge(request.headers.get('authorization'), env, {
    requireServiceRole: true,
  });
  if (!authCheck.ok) {
    return jsonResponse({ code: authCheck.code, error: authCheck.message }, authCheck.status, cors);
  }

  try {
    await fetch(
      `${authCheck.supabaseUrl}/rest/v1/sessions?user_id=eq.${encodeURIComponent(authCheck.uid)}`,
      {
        method: 'DELETE',
        headers: supabaseServiceHeaders(authCheck.serviceRoleKey),
      }
    );
    return jsonResponse({ ok: true, status: 'logged_out' }, 200, cors);
  } catch {
    return jsonResponse({ ok: true, status: 'logged_out' }, 200, cors);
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
  if (path === '/api/coins/wallet') {
    return handleCoinsWalletEdge(request, env, cors);
  }
  if (path === '/api/coins/unlock') {
    return handleCoinsUnlockEdge(request, env, cors);
  }
  if (path === '/api/session/register') {
    return handleSessionRegisterEdge(request, env, cors);
  }
  if (path === '/api/session/logout') {
    return handleSessionLogoutEdge(request, env, cors);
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
    const [{ diagnostic }, razorpayConfigured, supaCfg] = await Promise.all([
      resolveDriveServiceAccountCredsAsync(env),
      isRazorpayConfigured(env),
      resolveEdgeSupabaseConfig(env),
    ]);
    return jsonResponse(
      {
        ok: true,
        service: serviceName,
        proxy: true,
        supabaseConfigured: Boolean(supaCfg.url && (supaCfg.serviceRoleKey || supaCfg.anonKey)),
        supabaseAdminConfigured: Boolean(supaCfg.url && supaCfg.serviceRoleKey),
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
