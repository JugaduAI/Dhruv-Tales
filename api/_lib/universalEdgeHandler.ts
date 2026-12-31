import { paymentRecovery, recoveryRoutes } from './paymentRecovery.js';
import {confirmedCredit, validUnlockResult} from './starResults.js';
import type {
  AnalyticsDateRangePreset,
  AnalyticsTimeGranularity,
  Category,
  CoinTransaction,
  CoinWallet,
  Creator,
  Episode,
  ListeningHistoryEntry,
  SessionLogEntry,
  Story,
  UserProfile,
} from '../../src/types/index.js';
import {
  getDefaultMimeTypeForFormat,
  isValidId,
  isValidUuid,
  mapCategoryRow,
  mapCoinPackageRow,
  mapCreatorRow,
  mapDailyUnlockRow,
  mapEconomySettingsRow,
  mapEpisodeRow,
  mapListeningHistoryRow,
  mapProfileRow,
  mapSessionLogRow,
  mapStoryRow,
  mapTransactionRow,
  mapUnlockRow,
  mapWalletRow,
  sanitizeDeviceInfo,
  type DbRow,
} from './dbMappers.js';
import {
  canActorRunCmsAction,
  CMS_UUID_REGEX,
  isValidCmsRecordId,
  parseStrictNonNegativeRevision,
  sanitizeCreatorPayload,
  sanitizeEpisodePayload,
  sanitizePublicErrorMessage,
  sanitizeStoryPayload,
  sanitizeUserProfileAdminUpdatePayload,
} from './adminCmsCore.js';
import {
  computeAdminAnalyticsReport,
  computePerUserAnalytics,
  mapRpcAnalyticsSummaryToReport,
  resolveDateRangeBounds,
} from './analyticsEngine.js';
import {
  validatePriceChangePermission,
} from './coinEngine.js';
import {
  canAccessEpisode,
  resolveEffectiveEpisodePrice,
} from './episodeAccess.js';
import {
  validateResetConfirmation,
  type FreshLaunchResetOptions,
} from './freshLaunchPure.js';
import {
  DEFAULT_SITE_SETTINGS,
  sanitizeSiteSettings,
} from './siteSettingsPure.js';
import {
  buildRewardedAdNote,
  canWatchRewardedAd,
  getStartOfUtcDayIso,
  REWARDED_AD_NOTE_PREFIX,
  sanitizeRewardedAdConfig,
} from './adRewardCore.js';
import {
  checkSingleDeviceConflict,
  doesLogoutOwnSession,
  evaluateMultiDeviceStrike,
  getServerRoleRank,
  isDeviceWarningImmuneRole,
  parseTimestampMs,
  resolveServerRoleTier,
  shouldWriteProfileLastSeen,
} from './sessionPresenceCore.js';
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
  isDirectBrowserDownloadRequest,
  isSafePublicMediaUrl,
  normalizeUpstreamMediaUrl,
  sanitizeMediaContentType,
  validateRangeHeader,
} from './mediaProxySecurity.js';
import { translateEnHiText, validateTranslateInput } from './translateCore.js';
import {
  decodeBase64ImagePayload,
  uploadCoverToSupabaseStorage,
} from './coverUploadCore.js';
import { handleStorageApiRequest } from './storage/storageHandlers.js';
import { getStorageConfigSummary, type StorageEnv } from './storage/storageConfig.js';

export type SecretBindingValue = string | { get(): Promise<string> } | undefined;

export interface UniversalEdgeEnv extends RazorpayEnv, StorageEnv {
  RAZORPAY_WEBHOOK_SECRET?: SecretBindingValue;
  MEDIA_SIGNING_SECRET?: SecretBindingValue;
  ALLOWED_ORIGINS?: string;
  SUPABASE_URL?: SecretBindingValue;
  VITE_SUPABASE_URL?: SecretBindingValue;
  SUPABASE_ANON_KEY?: SecretBindingValue;
  VITE_SUPABASE_ANON_KEY?: SecretBindingValue;
  SUPABASE_SERVICE_ROLE_KEY?: SecretBindingValue;
}

interface EdgeProxyPayload {
  kind: 'url';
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
      sessionRow: DbRow | null;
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
  let sessionRow: DbRow | null = null;
  if (cfg.serviceRoleKey) {
    try {
      const [profileResp, sessionResp] = await Promise.all([
        fetch(
          `${cfg.url}/rest/v1/profiles?id=eq.${encodeURIComponent(user.id)}&select=id,email,phone_number,display_name,user_code,bio,preferred_language,preferred_format,role,is_disabled,warning_count,banned,banned_at,ban_reason,last_seen,avatar_initials,avatar_url,created_at,updated_at&limit=1`,
          { method: 'GET', headers: supabaseServiceHeaders(cfg.serviceRoleKey) }
        ),
        fetch(
          `${cfg.url}/rest/v1/sessions?user_id=eq.${encodeURIComponent(user.id)}&select=user_id,session_id,device_info,updated_at&limit=1`,
          { method: 'GET', headers: supabaseServiceHeaders(cfg.serviceRoleKey) }
        ),
      ]);
      const profileRows = profileResp.ok ? ((await profileResp.json()) as DbRow[]) : [];
      const sessionRows = sessionResp.ok ? ((await sessionResp.json()) as DbRow[]) : [];
      sessionRow = Array.isArray(sessionRows) ? (sessionRows[0] ?? null) : null;
      if (Array.isArray(profileRows) && profileRows[0]) {
        profile = mapProfileRow(profileRows[0], sessionRow);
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
    sessionRow,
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
    const cdnSecret = await resolveEdgeSecret(env.CDN_SIGNING_SECRET as SecretBindingValue);
    const supaServiceKey = await resolveEdgeSecret(env.SUPABASE_SERVICE_ROLE_KEY);
    const fallback = cdnSecret.length >= 16 ? cdnSecret : supaServiceKey;
    if (fallback && fallback.length >= 16) {
      keyMaterial = await crypto.subtle.digest(
        'SHA-256',
        TEXT_ENCODER.encode(`dhruv-tales:media-proxy-fallback:v1:${fallback}`)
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
      parsed.kind !== 'url' ||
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
  method: 'GET' | 'HEAD'
): Promise<Response> {
  let currentUrl = initialUrl;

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

    return upstream;
  }

  throw new Error('Too many redirects while streaming media.');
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

  const { target, format } = verification.payload;
  const rangeHeader = validateRangeHeader(request.headers.get('range') ?? undefined);
  const method = request.method === 'HEAD' ? 'HEAD' : 'GET';

  const safeCheck = isSafePublicMediaUrl(target);
  if (!safeCheck.ok) {
    return jsonResponse({ code: 'invalid_media_url', error: safeCheck.reason }, 400, cors);
  }

  try {
    const upstream = await fetchUpstreamSafe(safeCheck.url, rangeHeader, method);
    const upstreamCt = (upstream.headers.get('content-type') ?? '').toLowerCase();

    if (!upstream.ok && upstream.status !== 206) {
      return jsonResponse(
        {
          code: 'upstream_media_error',
          error: 'Unable to load media from source.',
        },
        upstream.status === 404 ? 404 : upstream.status === 403 ? 403 : 502,
        cors
      );
    }

    if (upstreamCt.includes('text/html') || upstreamCt.includes('application/json')) {
      return jsonResponse(
        {
          code: 'not_media_file',
          error: 'The remote URL did not return a valid audio or video stream.',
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
  } catch {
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
        `${cfg.url}/rest/v1/coin_packages?id=eq.${encodeURIComponent(packageId)}&select=id,name,name_hi,coins,bonus_coins,price_inr,active,sort_order,created_at,updated_at&limit=1`,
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
      const buyer = await verifySupabaseJwtEdge(request.headers.get('authorization'), env, {requireServiceRole:true});
      if (!buyer.ok) return jsonResponse({code:buyer.code,error:buyer.message},buyer.status,cors);
      notes.buyerUid = buyer.uid;
      notes.stars = String(pkg.coins + pkg.bonusCoins);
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

      const [authCheck, coinPackage] = await Promise.all([
        verifySupabaseJwtEdge(
          request.headers.get('authorization'),
          env,
          { requireServiceRole: true }
        ),
        lookupEdgeCoinPackage(packageId, env),
      ]);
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
          expectedUid: authCheck.uid,
          paymentId: verification.payment_id,
          expectedStars: coinPackage.coins + coinPackage.bonusCoins,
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

      if (!rpcResp.ok || !rpcPayload || typeof rpcPayload !== 'object' || !confirmedCredit(rpcPayload, authCheck.uid, totalStars, verification.payment_id)) {
        const rawErr =
          (rpcPayload && typeof rpcPayload.message === 'string' && rpcPayload.message) ||
          (rpcPayload && typeof rpcPayload.error === 'string' && rpcPayload.error) ||
          `HTTP ${rpcResp.status}`;
        console.error('[verify-payment] Star credit RPC failed:', verification.payment_id, rawErr);
        return jsonResponse(
          {
            verified: true,
            credited: false,
            order_id: verification.order_id,
            payment_id: verification.payment_id,
            code: 'credit_failed',
            error: `Payment ${verification.payment_id} was verified, but crediting Stars could not be completed automatically. Please contact support with payment ID ${verification.payment_id}.`,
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
      fetch(
        `${supabaseUrl}/rest/v1/wallets?user_id=eq.${encUid}&select=user_id,stars,lifetime_purchased,lifetime_spent,updated_at&limit=1`,
        { headers }
      ),
      fetch(
        `${supabaseUrl}/rest/v1/transactions?user_id=eq.${encUid}&select=id,user_id,type,stars,balance_after,episode_id,story_id,creator_id,note,created_at,razorpay_order_id&order=created_at.desc&limit=200`,
        { headers }
      ),
      fetch(
        `${supabaseUrl}/rest/v1/unlocks?user_id=eq.${encUid}&select=id,user_id,episode_id,story_id,creator_id,price_paid_stars,transaction_id,unlocked_at&order=unlocked_at.desc&limit=500`,
        { headers }
      ),
      fetch(
        `${supabaseUrl}/rest/v1/coin_packages?active=eq.true&select=id,name,name_hi,coins,bonus_coins,price_inr,active,sort_order,created_at,updated_at&order=sort_order.asc`,
        { headers }
      ),
      fetch(
        `${supabaseUrl}/rest/v1/economy_settings?id=eq.economy&select=id,daily_free_enabled,daily_free_limit,updated_at,updated_by_uid&limit=1`,
        { headers }
      ),
    ]);

    if (!walletResp.ok || !txResp.ok) {
      return jsonResponse(
        { code: 'wallet_read_failed', error: 'Unable to load Star wallet right now.' },
        500,
        cors
      );
    }

    const walletRows = (await walletResp.json().catch(() => null)) as DbRow[] | null;
    const txRows = (await txResp.json().catch(() => null)) as DbRow[] | null;
    if (!Array.isArray(walletRows) || !Array.isArray(txRows)) {
      return jsonResponse(
        { code: 'wallet_read_failed', error: 'Unable to load Star wallet right now.' },
        500,
        cors
      );
    }

    let unlockRows: DbRow[] = [];
    let unlocksOk = unlocksResp.ok;
    if (unlocksResp.ok) {
      const parsedUnlocks = await unlocksResp.json().catch(() => []);
      unlockRows = Array.isArray(parsedUnlocks) ? (parsedUnlocks as DbRow[]) : [];
    } else {
      const retryResp = await fetch(
        `${supabaseUrl}/rest/v1/unlocks?user_id=eq.${encUid}&select=id,user_id,episode_id,story_id,creator_id,price_paid_stars,transaction_id,unlocked_at&limit=500`,
        { headers }
      );
      if (retryResp.ok) {
        const parsedRetry = await retryResp.json().catch(() => []);
        unlockRows = Array.isArray(parsedRetry) ? (parsedRetry as DbRow[]) : [];
        unlocksOk = true;
      }
    }

    const pkgRows = pkgResp.ok ? ((await pkgResp.json()) as DbRow[]) : [];
    const ecoRows = ecoResp.ok ? ((await ecoResp.json()) as DbRow[]) : [];

    const wallet = mapWalletRow(uid, walletRows[0] ?? null);
    const transactions = (Array.isArray(txRows) ? txRows : []).map(mapTransactionRow);
    const unlocks = unlockRows.map(mapUnlockRow).filter((u) => Boolean(u.episodeId));
    const dbPackages = (Array.isArray(pkgRows) ? pkgRows : []).map(mapCoinPackageRow);
    const packages = dbPackages.length > 0 ? dbPackages : DEFAULT_COIN_PACKAGES;
    const economySettings = mapEconomySettingsRow(ecoRows[0] ?? null);

    return jsonResponse(
      { wallet, transactions, unlocks, unlocksOk, packages, economySettings },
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

async function handleCoinsAdRewardEdge(
  request: Request,
  env: UniversalEdgeEnv,
  cors: Record<string, string>
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse(
      { code: 'method_not_allowed', error: 'Use POST /api/coins/ad-reward.' },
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

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return jsonResponse({ code: 'invalid_body', error: 'Invalid JSON request body.' }, 400, cors);
  }

  if (body.completed !== true) {
    return jsonResponse(
      {
        code: 'ad_not_completed',
        error: 'Stars are awarded only after finishing the rewarded ad.',
      },
      400,
      cors
    );
  }

  const { supabaseUrl, serviceRoleKey, uid } = authCheck;
  const headers = supabaseServiceHeaders(serviceRoleKey);
  const encUid = encodeURIComponent(uid);

  try {
    const startOfDayUtc = encodeURIComponent(getStartOfUtcDayIso());
    const notePrefix = encodeURIComponent(`${REWARDED_AD_NOTE_PREFIX}%`);
    const [settingsResp, quotaResp] = await Promise.all([
      fetch(`${supabaseUrl}/rest/v1/site_settings?id=eq.main&select=branding&limit=1`, { headers }),
      fetch(
        `${supabaseUrl}/rest/v1/transactions?select=id&user_id=eq.${encUid}&type=eq.bonus&created_at=gte.${startOfDayUtc}&note=ilike.${notePrefix}&limit=51`,
        { headers }
      ),
    ]);
    const settingsRows = settingsResp.ok ? ((await settingsResp.json()) as DbRow[]) : [];
    const settings = sanitizeSiteSettings(
      settingsRows[0] ? { branding: settingsRows[0].branding } : null
    );
    const adConfig = sanitizeRewardedAdConfig(settings.branding.rewardedAdConfig);

    if (!quotaResp.ok) {
      return jsonResponse(
        { code: 'quota_check_failed', error: 'Unable to verify daily rewarded ad quota right now.' },
        500,
        cors
      );
    }

    const quotaRows = (await quotaResp.json()) as DbRow[];
    const watchedToday = Array.isArray(quotaRows) ? quotaRows.length : 0;
    const eligibility = canWatchRewardedAd(adConfig, watchedToday);

    if (!eligibility.allowed) {
      return jsonResponse(
        {
          code: eligibility.reason ?? 'daily_limit_reached',
          error:
            eligibility.reason === 'disabled'
              ? 'Rewarded ads are currently paused by an administrator.'
              : `Daily rewarded ad limit reached (${adConfig.dailyLimit}/${adConfig.dailyLimit}). Try again tomorrow.`,
        },
        429,
        cors
      );
    }

    const note = buildRewardedAdNote(body.adapter, adConfig.rewardStars);
    const rpcResp = await fetch(`${supabaseUrl}/rest/v1/rpc/admin_adjust_wallet`, {
      method: 'POST',
      headers: supabaseServiceHeaders(serviceRoleKey, {
        'Content-Type': 'application/json',
      }),
      body: JSON.stringify({
        p_user: uid,
        p_type: 'bonus',
        p_stars: adConfig.rewardStars,
        p_note: note,
        p_episode_id: null,
        p_story_id: null,
      }),
    });

    if (!rpcResp.ok) {
      return jsonResponse(
        { code: 'reward_credit_failed', error: 'Unable to credit rewarded ad Stars right now.' },
        500,
        cors
      );
    }

    const result = (await rpcResp.json()) as {
      ok?: boolean;
      error?: string;
      wallet?: Record<string, unknown>;
      transaction?: Record<string, unknown>;
    };

    if (!result?.ok) {
      return jsonResponse(
        {
          code: 'reward_credit_failed',
          error: result?.error ?? 'Unable to credit rewarded ad Stars right now.',
        },
        400,
        cors
      );
    }

    return jsonResponse(
      {
        ok: true,
        starsAwarded: adConfig.rewardStars,
        watchedToday: watchedToday + 1,
        dailyLimit: adConfig.dailyLimit,
        wallet: result.wallet,
        transaction: result.transaction,
      },
      200,
      cors
    );
  } catch (err) {
    console.error('[edge/api/coins/ad-reward] Unexpected error:', err);
    return jsonResponse(
      { code: 'internal_error', error: 'Unable to credit rewarded ad Stars right now.' },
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
    const rawExpectedPrice = body.expectedPrice;
    const hasExpectedPrice =
      typeof rawExpectedPrice === 'number' &&
      Number.isSafeInteger(rawExpectedPrice) &&
      rawExpectedPrice >= 0;

    if (!hasExpectedPrice) { return jsonResponse({code:'price_required',error:'Refresh the episode price.'}, 400, cors); }
    {
      const hdrs = supabaseServiceHeaders(authCheck.serviceRoleKey);
      const encUid = encodeURIComponent(authCheck.uid);
      const encEp = encodeURIComponent(episodeId);
      const [epResp, unlockResp] = await Promise.all([
        fetch(
          `${authCheck.supabaseUrl}/rest/v1/episodes?id=eq.${encEp}&select=id,story_id,price_stars,is_deleted&limit=1`,
          { headers: hdrs }
        ),
        fetch(
          `${authCheck.supabaseUrl}/rest/v1/unlocks?user_id=eq.${encUid}&episode_id=eq.${encEp}&select=id&limit=1`,
          { headers: hdrs }
        ),
      ]);
      if (!epResp.ok || !unlockResp.ok) throw new Error('Price check unavailable');
      const epRows = await epResp.json() as DbRow[];
      const unlockRows = await unlockResp.json() as DbRow[];
      if (!Array.isArray(epRows) || !Array.isArray(unlockRows)) throw new Error('Invalid price check');
      const epRow = epRows[0];
      if (!epRow || epRow.is_deleted !== false) { return jsonResponse({code:'episode_not_found',error:'Episode unavailable.'}, 404, cors); }
      if (!epRow.story_id || !Number.isSafeInteger(epRow.price_stars)) throw new Error('Invalid episode');
      if (unlockRows.length === 0) {
        const storyId = typeof epRow.story_id === 'string' ? epRow.story_id : '';
        let serverPrice = Math.max(0, Number(epRow.price_stars ?? 0));
        if (storyId) {
          const storyResp = await fetch(
            `${authCheck.supabaseUrl}/rest/v1/stories?id=eq.${encodeURIComponent(storyId)}&select=price_override_coins&limit=1`,
            { headers: hdrs }
          );
          const storyRows = storyResp.ok ? ((await storyResp.json().catch(() => [])) as DbRow[]) : [];
          if (!Array.isArray(storyRows) || !storyRows[0]) throw new Error('Story unavailable');
          const override = storyRows[0].price_override_coins;
          if (override !== null && !Number.isSafeInteger(override)) throw new Error('Invalid price');
          if (typeof override === 'number' && Number.isFinite(override) && override >= 0) {
            serverPrice = Math.floor(override);
          }
        }
        if (serverPrice > rawExpectedPrice) {
          return jsonResponse(
            {
              code: 'price_changed',
              error: `Episode price updated to ${serverPrice} Stars. Please review and confirm before unlocking.`,
              effectivePrice: serverPrice,
              requiredCoins: serverPrice,
              expectedPrice: rawExpectedPrice,
            },
            409,
            cors
          );
        }
      }
    }

    const rpcResp = await fetch(`${authCheck.supabaseUrl}/rest/v1/rpc/unlock_episode_checked`, {
      method: 'POST',
      headers: supabaseServiceHeaders(authCheck.serviceRoleKey, {
        'Content-Type': 'application/json',
      }),
      body: JSON.stringify({
        p_user: authCheck.uid,
        p_episode: episodeId,
        p_max_price: rawExpectedPrice,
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

    if (result.status === 'price_changed' && typeof result.effectivePrice === 'number' &&
        Number.isSafeInteger(result.effectivePrice) && result.effectivePrice > rawExpectedPrice) {
      return jsonResponse({code:'price_changed',error:'Review the updated price.',effectivePrice:result.effectivePrice}, 409, cors);
    }
    if (result.status === 'daily_access') {
      return jsonResponse({code:'daily_access',error:'Already unlocked. Refresh this story.'}, 409, cors);
    }
    if (!validUnlockResult(result, authCheck.uid, episodeId)) {
      throw new Error('Unconfirmed unlock result');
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

  const rawDeviceId =
    (typeof body.deviceId === 'string' && body.deviceId.trim()) || sessionId;
  const deviceId = rawDeviceId.replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 128) || sessionId;
  const baseDeviceInfo = sanitizeDeviceInfo(body.deviceInfo);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  try {
    const existingSession = authCheck.sessionRow ?? null;
    const settingsRes = await fetch(
      `${authCheck.supabaseUrl}/rest/v1/site_settings?id=eq.main&select=branding&limit=1`,
      { headers: supabaseServiceHeaders(authCheck.serviceRoleKey) }
    );

    const settingsRows = settingsRes.ok
      ? ((await settingsRes.json()) as Array<Record<string, unknown>>)
      : [];
    const branding =
      settingsRows[0]?.branding && typeof settingsRows[0].branding === 'object'
        ? (settingsRows[0].branding as Record<string, unknown>)
        : null;
    const roleDirectory =
      branding?.roleDirectory && typeof branding.roleDirectory === 'object'
        ? (branding.roleDirectory as Record<string, unknown>)
        : null;
    const actorTier = resolveServerRoleTier({
      uid: authCheck.uid,
      dbRole: authCheck.profile?.role,
      roleDirectory,
    });
    const isImmune = isDeviceWarningImmuneRole(actorTier);

    if (isImmune) {
      const deviceInfo = {
        ...baseDeviceInfo,
        deviceId,
        presence: 'active' as const,
        lastInteractionAt: nowMs,
      };
      const existingSid =
        typeof existingSession?.session_id === 'string'
          ? existingSession.session_id.trim()
          : '';
      if (!existingSid || existingSid.startsWith('revoked_')) {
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
        }).catch(() => undefined);
      }
      await fetch(
        `${authCheck.supabaseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(authCheck.uid)}`,
        {
          method: 'PATCH',
          headers: supabaseServiceHeaders(authCheck.serviceRoleKey, {
            'Content-Type': 'application/json',
            Prefer: 'return=minimal',
          }),
          body: JSON.stringify({ last_seen: nowIso, updated_at: nowIso }),
        }
      ).catch(() => undefined);

      return jsonResponse(
        {
          ok: true,
          status: 'registered',
          immune: true,
          warningCount: 0,
          sessionId,
          replacedPrevious: false,
          profile: authCheck.profile,
          activeDevice: {
            deviceId,
            sessionId,
            deviceInfo,
            presence: 'active',
            lastInteractionAt: nowMs,
            registeredAt: nowMs,
            lastSeen: nowMs,
          },
        },
        200,
        cors
      );
    }

    // Enforce strict single-device login: block if a DIFFERENT device is currently active
    const conflict = checkSingleDeviceConflict({
      existingSession,
      incomingDeviceId: deviceId,
      incomingSessionId: sessionId,
      nowMs,
    });

    if (conflict.blocked) {
      const strike = evaluateMultiDeviceStrike({
        currentWarningCount: authCheck.profile?.warningCount ?? 0,
        activeDeviceLabel: conflict.activeDeviceLabel,
        incomingDeviceLabel: baseDeviceInfo.label,
      });

      if (strike.action === 'ban') {
        const revokedSessionId = `revoked_ban_${crypto.randomUUID()}`;
        await Promise.all([
          fetch(
            `${authCheck.supabaseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(authCheck.uid)}`,
            {
              method: 'PATCH',
              headers: supabaseServiceHeaders(authCheck.serviceRoleKey, {
                'Content-Type': 'application/json',
                Prefer: 'return=minimal',
              }),
              body: JSON.stringify({
                warning_count: strike.warningCount,
                banned: true,
                is_disabled: true,
                banned_at: nowIso,
                ban_reason: strike.banReason,
                updated_at: nowIso,
              }),
            }
          ),
          fetch(`${authCheck.supabaseUrl}/rest/v1/sessions?on_conflict=user_id`, {
            method: 'POST',
            headers: supabaseServiceHeaders(authCheck.serviceRoleKey, {
              'Content-Type': 'application/json',
              Prefer: 'resolution=merge-duplicates,return=minimal',
            }),
            body: JSON.stringify({
              user_id: authCheck.uid,
              session_id: revokedSessionId,
              device_info: {
                label: 'Banned (multi-device violation)',
                platform: baseDeviceInfo.platform,
                presence: 'inactive',
              },
              updated_at: nowIso,
            }),
          }),
          fetch(`${authCheck.supabaseUrl}/rest/v1/session_logs`, {
            method: 'POST',
            headers: supabaseServiceHeaders(authCheck.serviceRoleKey, {
              'Content-Type': 'application/json',
              Prefer: 'return=minimal',
            }),
            body: JSON.stringify({
              user_id: authCheck.uid,
              device_id: deviceId,
              device_info: { ...baseDeviceInfo, deviceId },
              event_type: strike.eventType,
              warning_count_after: strike.warningCount,
              banned_after: true,
              note: strike.note,
            }),
          }).catch(() => undefined),
        ]);

        return jsonResponse(
          {
            ok: false,
            status: 'banned',
            code: 'account_banned',
            banned: true,
            warningCount: strike.warningCount,
            maxWarnings: strike.maxWarnings,
            reason: strike.banReason,
            error: strike.banReason,
          },
          403,
          cors
        );
      }

      await Promise.all([
        fetch(
          `${authCheck.supabaseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(authCheck.uid)}`,
          {
            method: 'PATCH',
            headers: supabaseServiceHeaders(authCheck.serviceRoleKey, {
              'Content-Type': 'application/json',
              Prefer: 'return=minimal',
            }),
            body: JSON.stringify({
              warning_count: strike.warningCount,
              updated_at: nowIso,
            }),
          }
        ),
        fetch(`${authCheck.supabaseUrl}/rest/v1/session_logs`, {
          method: 'POST',
          headers: supabaseServiceHeaders(authCheck.serviceRoleKey, {
            'Content-Type': 'application/json',
            Prefer: 'return=minimal',
          }),
          body: JSON.stringify({
            user_id: authCheck.uid,
            device_id: deviceId,
            device_info: { ...baseDeviceInfo, deviceId },
            event_type: strike.eventType,
            warning_count_after: strike.warningCount,
            banned_after: false,
            note: strike.note,
          }),
        }).catch(() => undefined),
      ]);

      return jsonResponse(
        {
          ok: false,
          status: 'blocked',
          code: 'DEVICE_ALREADY_ACTIVE',
          warningCount: strike.warningCount,
          maxWarnings: strike.maxWarnings,
          activeDeviceLabel: conflict.activeDeviceLabel ?? 'another device',
          lastSeen: conflict.lastSeenMs ?? null,
          error: strike.message,
        },
        409,
        cors
      );
    }

    const deviceInfo = {
      ...baseDeviceInfo,
      deviceId,
      presence: 'active' as const,
      lastInteractionAt: nowMs,
    };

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

    await Promise.all([
      fetch(
        `${authCheck.supabaseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(authCheck.uid)}`,
        {
          method: 'PATCH',
          headers: supabaseServiceHeaders(authCheck.serviceRoleKey, {
            'Content-Type': 'application/json',
            Prefer: 'return=minimal',
          }),
          body: JSON.stringify({ last_seen: nowIso, updated_at: nowIso }),
        }
      ).catch(() => undefined),
      fetch(`${authCheck.supabaseUrl}/rest/v1/session_logs`, {
        method: 'POST',
        headers: supabaseServiceHeaders(authCheck.serviceRoleKey, {
          'Content-Type': 'application/json',
          Prefer: 'return=minimal',
        }),
        body: JSON.stringify({
          user_id: authCheck.uid,
          device_id: deviceId,
          device_info: deviceInfo,
          event_type: 'login_registered',
          warning_count_after: authCheck.profile?.warningCount ?? 0,
          banned_after: false,
          note: `Active session registered on ${deviceInfo.label}.`,
        }),
      }).catch(() => undefined),
    ]);

    return jsonResponse(
      {
        ok: true,
        status: 'registered',
        sessionId,
        replacedPrevious: false,
        profile: authCheck.profile,
        activeDevice: {
          deviceId,
          sessionId,
          deviceInfo,
          presence: 'active',
          lastInteractionAt: nowMs,
          registeredAt: nowMs,
          lastSeen: nowMs,
        },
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

async function handleSessionHeartbeatEdge(
  request: Request,
  env: UniversalEdgeEnv,
  cors: Record<string, string>
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse(
      { code: 'method_not_allowed', error: 'Use POST /api/session/heartbeat.' },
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

  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }

  const sessionId =
    typeof body.sessionId === 'string' ? body.sessionId.trim().slice(0, 128) : '';
  const deviceId =
    typeof body.deviceId === 'string' ? body.deviceId.trim().slice(0, 128) : '';
  const presence: 'active' | 'inactive' =
    body.presence === 'inactive' ? 'inactive' : 'active';

  if (!sessionId) {
    return jsonResponse({ code: 'missing_session_id', error: 'Missing sessionId.' }, 400, cors);
  }

  try {
    const existing = authCheck.sessionRow ?? null;
    const settingsRes = await fetch(
      `${authCheck.supabaseUrl}/rest/v1/site_settings?id=eq.main&select=branding&limit=1`,
      { headers: supabaseServiceHeaders(authCheck.serviceRoleKey) }
    );
    const settingsRows = settingsRes.ok
      ? ((await settingsRes.json()) as Array<Record<string, unknown>>)
      : [];
    const branding =
      settingsRows[0]?.branding && typeof settingsRows[0].branding === 'object'
        ? (settingsRows[0].branding as Record<string, unknown>)
        : null;
    const roleDirectory =
      branding?.roleDirectory && typeof branding.roleDirectory === 'object'
        ? (branding.roleDirectory as Record<string, unknown>)
        : null;
    const actorTier = resolveServerRoleTier({
      uid: authCheck.uid,
      dbRole: authCheck.profile?.role,
      roleDirectory,
    });
    const isImmune = isDeviceWarningImmuneRole(actorTier);

    const currentSid =
      typeof existing?.session_id === 'string' ? existing.session_id.trim() : '';

    if (!isImmune && (!currentSid || currentSid.startsWith('revoked_') || currentSid !== sessionId)) {
      return jsonResponse(
        {
          ok: false,
          code: 'SESSION_REPLACED',
          error:
            'Your session ended because this account was signed in on another device or signed out.',
        },
        401,
        cors
      );
    }

    const prevLastSeenMs = parseTimestampMs(authCheck.profile?.lastSeen);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    if (isImmune && currentSid !== sessionId) {
      if (
        presence === 'active' &&
        shouldWriteProfileLastSeen({ previousLastSeenMs: prevLastSeenMs, nowMs })
      ) {
        await fetch(
          `${authCheck.supabaseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(authCheck.uid)}`,
          {
            method: 'PATCH',
            headers: supabaseServiceHeaders(authCheck.serviceRoleKey, {
              'Content-Type': 'application/json',
              Prefer: 'return=minimal',
            }),
            body: JSON.stringify({ last_seen: nowIso }),
          }
        ).catch(() => undefined);
      }
      return jsonResponse(
        { ok: true, immune: true, sessionId, presence, updatedAt: nowMs },
        200,
        cors
      );
    }

    const prevInfo = sanitizeDeviceInfo(existing?.device_info);
    const incomingInfo = body.deviceInfo ? sanitizeDeviceInfo(body.deviceInfo) : null;
    const presenceChanged = prevInfo.presence !== presence;

    const nextDeviceInfo = {
      ...prevInfo,
      ...(incomingInfo
        ? {
            label: incomingInfo.label,
            platform: incomingInfo.platform,
            userAgent: incomingInfo.userAgent,
          }
        : {}),
      deviceId: deviceId || prevInfo.deviceId || sessionId,
      presence,
      lastInteractionAt:
        presence === 'active' ? nowMs : prevInfo.lastInteractionAt ?? nowMs,
    };

    await fetch(
      `${authCheck.supabaseUrl}/rest/v1/sessions?user_id=eq.${encodeURIComponent(authCheck.uid)}&session_id=eq.${encodeURIComponent(sessionId)}`,
      {
        method: 'PATCH',
        headers: supabaseServiceHeaders(authCheck.serviceRoleKey, {
          'Content-Type': 'application/json',
          Prefer: 'return=minimal',
        }),
        body: JSON.stringify({
          device_info: nextDeviceInfo,
          updated_at: nowIso,
        }),
      }
    );

    if (
      presence === 'active' &&
      shouldWriteProfileLastSeen({
        previousLastSeenMs: prevLastSeenMs,
        nowMs,
        presenceChanged,
      })
    ) {
      await fetch(
        `${authCheck.supabaseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(authCheck.uid)}`,
        {
          method: 'PATCH',
          headers: supabaseServiceHeaders(authCheck.serviceRoleKey, {
            'Content-Type': 'application/json',
            Prefer: 'return=minimal',
          }),
          body: JSON.stringify({ last_seen: nowIso }),
        }
      ).catch(() => undefined);
    }

    return jsonResponse({ ok: true, sessionId, presence, updatedAt: nowMs }, 200, cors);
  } catch {
    return jsonResponse(
      { code: 'internal_error', error: 'Unable to update session presence right now.' },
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

  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }
  const requestedSessionId =
    (typeof body.sessionId === 'string' && body.sessionId.trim()) ||
    request.headers.get('x-session-id')?.trim() ||
    null;
  const requestedDeviceId =
    typeof body.deviceId === 'string' && body.deviceId.trim() ? body.deviceId.trim() : null;

  try {
    const existingRes = await fetch(
      `${authCheck.supabaseUrl}/rest/v1/sessions?user_id=eq.${encodeURIComponent(authCheck.uid)}&select=session_id,device_info&limit=1`,
      { headers: supabaseServiceHeaders(authCheck.serviceRoleKey) }
    );
    const existingRows = existingRes.ok
      ? ((await existingRes.json()) as Array<Record<string, unknown>>)
      : [];
    const existingSession = existingRows[0] ?? null;

    let clearedActiveDevice = false;
    if (
      doesLogoutOwnSession({
        existingSession,
        requestedSessionId,
        requestedDeviceId,
      })
    ) {
      await fetch(
        `${authCheck.supabaseUrl}/rest/v1/sessions?user_id=eq.${encodeURIComponent(authCheck.uid)}`,
        {
          method: 'DELETE',
          headers: supabaseServiceHeaders(authCheck.serviceRoleKey),
        }
      );
      clearedActiveDevice = true;
    }

    return jsonResponse({ ok: true, status: 'logged_out', clearedActiveDevice }, 200, cors);
  } catch {
    return jsonResponse({ ok: true, status: 'logged_out', clearedActiveDevice: false }, 200, cors);
  }
}

async function handleSessionStatusEdge(
  request: Request,
  url: URL,
  env: UniversalEdgeEnv,
  cors: Record<string, string>
): Promise<Response> {
  if (request.method !== 'GET') {
    return jsonResponse(
      { code: 'method_not_allowed', error: 'Use GET /api/session/status.' },
      405,
      { ...cors, Allow: 'GET' }
    );
  }

  const uid = (url.searchParams.get('uid') || '').trim();
  if (!isValidUuid(uid)) {
    return jsonResponse(
      { code: 'invalid_user', error: 'Valid uid query parameter is required.' },
      400,
      cors
    );
  }

  const cfg = await resolveEdgeSupabaseConfig(env);
  if (!cfg.url || !cfg.serviceRoleKey) {
    return jsonResponse(
      {
        ok: false,
        code: 'server_not_configured',
        error: 'Supabase server credentials are not configured.',
      },
      503,
      cors
    );
  }

  try {
    const resp = await fetch(
      `${cfg.url}/rest/v1/profiles?id=eq.${encodeURIComponent(uid)}&select=banned,is_disabled&limit=1`,
      { headers: supabaseServiceHeaders(cfg.serviceRoleKey) }
    );
    if (!resp.ok) {
      throw new Error(`Supabase status lookup failed (${resp.status})`);
    }
    const rows = (await resp.json()) as Array<{ banned?: boolean; is_disabled?: boolean }>;
    const row = rows[0] ?? null;
    const banned = Boolean(row?.banned || row?.is_disabled);
    return jsonResponse(
      { ok: true, banned },
      200,
      { ...cors, 'Cache-Control': 'private, no-store, max-age=0' }
    );
  } catch {
    return jsonResponse(
      {
        ok: false,
        code: 'status_unavailable',
        error: 'Unable to check account status right now.',
      },
      503,
      cors
    );
  }
}

async function writeEdgeAuditLog(
  supabaseUrl: string,
  serviceRoleKey: string,
  entry: {
    adminId: string;
    adminEmail: string;
    action: string;
    target: string;
    targetId: string;
    summary: string;
    details?: Record<string, unknown>;
  }
): Promise<void> {
  try {
    await fetch(`${supabaseUrl}/rest/v1/audit_logs`, {
      method: 'POST',
      headers: supabaseServiceHeaders(serviceRoleKey, {
        'Content-Type': 'application/json',
        Prefer: 'return=minimal',
      }),
      body: JSON.stringify({
        admin_id: isValidUuid(entry.adminId) ? entry.adminId : null,
        admin_email: entry.adminEmail || '',
        action: entry.action,
        target: entry.target,
        target_id: entry.targetId,
        summary: entry.summary.slice(0, 400),
        details: entry.details ?? {},
        created_at: new Date().toISOString(),
      }),
    });
  } catch {
    // Audit logging is best-effort and should not break primary mutations
  }
}

async function requireEdgeAdmin(
  request: Request,
  env: UniversalEdgeEnv,
  cors: Record<string, string>
): Promise<
  | {
      ok: true;
      uid: string;
      email: string;
      profile: NonNullable<ReturnType<typeof mapProfileRow>>;
      supabaseUrl: string;
      serviceRoleKey: string;
    }
  | { ok: false; response: Response }
> {
  const authCheck = await verifySupabaseJwtEdge(request.headers.get('authorization'), env, {
    requireServiceRole: true,
  });
  if (!authCheck.ok) {
    return {
      ok: false,
      response: jsonResponse(
        {
          code: authCheck.code,
          error: authCheck.message,
          ...(authCheck.banReason ? { reason: authCheck.banReason } : {}),
        },
        authCheck.status,
        cors
      ),
    };
  }
  if (!authCheck.profile || authCheck.profile.role !== 'admin') {
    return {
      ok: false,
      response: jsonResponse(
        { code: 'forbidden', error: 'Administrator privileges are required for this action.' },
        403,
        cors
      ),
    };
  }
  return {
    ok: true,
    uid: authCheck.uid,
    email: authCheck.email,
    profile: authCheck.profile,
    supabaseUrl: authCheck.supabaseUrl,
    serviceRoleKey: authCheck.serviceRoleKey,
  };
}



async function handleCoinsAdminAdjustEdge(
  request: Request,
  env: UniversalEdgeEnv,
  cors: Record<string, string>
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse(
      { code: 'method_not_allowed', error: 'Use POST /api/coins/admin-adjust.' },
      405,
      cors
    );
  }
  const admin = await requireEdgeAdmin(request, env, cors);
  if (!admin.ok) return admin.response;

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return jsonResponse({ code: 'invalid_body', error: 'Invalid JSON request body.' }, 400, cors);
  }

  const targetUid = typeof body.targetUid === 'string' ? body.targetUid.trim() : '';
  const txType = typeof body.type === 'string' ? body.type.trim() : '';
  const amount = typeof body.amount === 'number' ? Math.trunc(body.amount) : NaN;
  const note = typeof body.note === 'string' ? body.note.trim() : '';
  const episodeId =
    typeof body.episodeId === 'string' && isValidId(body.episodeId.trim())
      ? body.episodeId.trim()
      : null;
  const storyId =
    typeof body.storyId === 'string' && isValidId(body.storyId.trim())
      ? body.storyId.trim()
      : null;

  if (!isValidUuid(targetUid)) {
    return jsonResponse({ code: 'invalid_user', error: 'Provide a valid targetUid.' }, 400, cors);
  }
  if (txType !== 'admin_adjust' && txType !== 'bonus' && txType !== 'refund') {
    return jsonResponse(
      { code: 'invalid_type', error: 'type must be "admin_adjust", "bonus", or "refund".' },
      400,
      cors
    );
  }
  if (!Number.isFinite(amount) || amount === 0) {
    return jsonResponse(
      { code: 'invalid_adjustment', error: 'Amount must be a non-zero integer.' },
      400,
      cors
    );
  }
  if (note.length < 3) {
    return jsonResponse(
      {
        code: 'reason_required',
        error: 'A written reason is required when adding or deducting stars (minimum 3 characters).',
      },
      400,
      cors
    );
  }

  try {
    const rpcRes = await fetch(`${admin.supabaseUrl}/rest/v1/rpc/admin_adjust_wallet`, {
      method: 'POST',
      headers: supabaseServiceHeaders(admin.serviceRoleKey, {
        'Content-Type': 'application/json',
      }),
      body: JSON.stringify({
        p_user: targetUid,
        p_type: txType,
        p_stars: amount,
        p_note: note,
        p_episode_id: episodeId,
        p_story_id: storyId,
      }),
    });

    if (!rpcRes.ok) {
      const errText = await rpcRes.text();
      console.error('[coins/admin-adjust] RPC failed:', rpcRes.status, errText);
      return jsonResponse(
        { code: 'rpc_error', error: 'Unable to adjust user Star wallet.' },
        500,
        cors
      );
    }

    const result = (await rpcRes.json()) as {
      ok?: boolean;
      error?: string;
      wallet?: { balance?: number } & Record<string, unknown>;
      transaction?: Record<string, unknown>;
    };

    if (!result?.ok) {
      return jsonResponse(
        { code: 'invalid_adjustment', error: result?.error ?? 'Unable to apply wallet adjustment.' },
        400,
        cors
      );
    }

    await writeEdgeAuditLog(admin.supabaseUrl, admin.serviceRoleKey, {
      adminId: admin.uid,
      adminEmail: admin.email,
      action: 'wallet_admin_adjust',
      target: 'wallets',
      targetId: targetUid,
      summary: `Admin ${txType} of ${amount > 0 ? `+${amount}` : amount} stars for ${targetUid} (new balance: ${result.wallet?.balance ?? 0}) — ${note}`,
      details: {
        type: txType,
        amount,
        note,
        episodeId,
        storyId,
        newBalance: result.wallet?.balance ?? null,
      },
    });

    return jsonResponse(
      {
        wallet: result.wallet,
        transaction: result.transaction,
      },
      200,
      cors
    );
  } catch {
    return jsonResponse(
      { code: 'internal_error', error: 'Unable to adjust user Star wallet right now.' },
      500,
      cors
    );
  }
}

async function handleCoinsPricingEdge(
  request: Request,
  env: UniversalEdgeEnv,
  cors: Record<string, string>
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse(
      { code: 'method_not_allowed', error: 'Use POST /api/coins/pricing.' },
      405,
      cors
    );
  }
  const admin = await requireEdgeAdmin(request, env, cors);
  if (!admin.ok) return admin.response;

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return jsonResponse({ code: 'invalid_body', error: 'Invalid JSON request body.' }, 400, cors);
  }

  const target = body.target;
  if (target !== 'episode_price' && target !== 'story_override') {
    return jsonResponse(
      { code: 'invalid_target', error: 'target must be "episode_price" or "story_override".' },
      400,
      cors
    );
  }

  const rawPrice = body.priceCoins;
  const priceCoins = rawPrice === null ? null : typeof rawPrice === 'number' ? rawPrice : NaN;
  const permission = validatePriceChangePermission({
    actorRole: admin.profile.role,
    target,
    isExistingResource: true,
    newPriceCoins: priceCoins,
  });

  if (!permission.allowed) {
    return jsonResponse(
      {
        code: permission.code ?? 'forbidden',
        error: permission.error ?? 'Not authorized to change pricing.',
      },
      permission.code === 'invalid_price' ? 400 : 403,
      cors
    );
  }

  const nowIso = new Date().toISOString();
  try {
    if (target === 'episode_price') {
      const episodeId = typeof body.episodeId === 'string' ? body.episodeId.trim() : '';
      if (!isValidId(episodeId)) {
        return jsonResponse({ code: 'invalid_episode', error: 'Provide a valid episodeId.' }, 400, cors);
      }

      const patchRes = await fetch(
        `${admin.supabaseUrl}/rest/v1/episodes?id=eq.${encodeURIComponent(episodeId)}`,
        {
          method: 'PATCH',
          headers: supabaseServiceHeaders(admin.serviceRoleKey, {
            'Content-Type': 'application/json',
            Prefer: 'return=representation',
          }),
          body: JSON.stringify({ price_stars: priceCoins, updated_at: nowIso }),
        }
      );
      const updatedRows = patchRes.ok ? ((await patchRes.json()) as DbRow[]) : [];
      if (updatedRows.length === 0) {
        return jsonResponse({ code: 'episode_not_found', error: 'Episode not found.' }, 404, cors);
      }

      const epTitle = String(updatedRows[0].title ?? episodeId);
      await writeEdgeAuditLog(admin.supabaseUrl, admin.serviceRoleKey, {
        adminId: admin.uid,
        adminEmail: admin.email,
        action: 'episode_price_change',
        target: 'episodes',
        targetId: episodeId,
        summary: `Changed episode "${epTitle}" price to ${priceCoins} stars`,
        details: { nextPrice: priceCoins },
      });

      return jsonResponse(
        { ok: true, updated: true, target: 'episode_price', episodeId, priceCoins },
        200,
        cors
      );
    }

    const storyId = typeof body.storyId === 'string' ? body.storyId.trim() : '';
    if (!isValidId(storyId)) {
      return jsonResponse({ code: 'invalid_story', error: 'Provide a valid storyId.' }, 400, cors);
    }

    const patchRes = await fetch(
      `${admin.supabaseUrl}/rest/v1/stories?id=eq.${encodeURIComponent(storyId)}`,
      {
        method: 'PATCH',
        headers: supabaseServiceHeaders(admin.serviceRoleKey, {
          'Content-Type': 'application/json',
          Prefer: 'return=representation',
        }),
        body: JSON.stringify({ price_override_coins: priceCoins, updated_at: nowIso }),
      }
    );
    const updatedRows = patchRes.ok ? ((await patchRes.json()) as DbRow[]) : [];
    if (updatedRows.length === 0) {
      return jsonResponse({ code: 'story_not_found', error: 'Story not found.' }, 404, cors);
    }

    const storyTitle = String(updatedRows[0].title ?? storyId);
    await writeEdgeAuditLog(admin.supabaseUrl, admin.serviceRoleKey, {
      adminId: admin.uid,
      adminEmail: admin.email,
      action: 'story_price_override',
      target: 'stories',
      targetId: storyId,
      summary:
        priceCoins === null
          ? `Cleared story-level Star price override for "${storyTitle}"`
          : `Set story-level Star price override for "${storyTitle}" to ${priceCoins} stars`,
      details: { nextOverride: priceCoins },
    });

    return jsonResponse(
      { ok: true, updated: true, target: 'story_override', storyId, priceOverrideCoins: priceCoins },
      200,
      cors
    );
  } catch {
    return jsonResponse(
      { code: 'internal_error', error: 'Unable to update pricing right now.' },
      500,
      cors
    );
  }
}

async function handleSessionAdminEdge(
  request: Request,
  env: UniversalEdgeEnv,
  cors: Record<string, string>
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse(
      { code: 'method_not_allowed', error: 'Use POST /api/session/admin.' },
      405,
      cors
    );
  }
  const admin = await requireEdgeAdmin(request, env, cors);
  if (!admin.ok) return admin.response;

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return jsonResponse({ code: 'invalid_body', error: 'Invalid JSON request body.' }, 400, cors);
  }

  const targetUid = typeof body.targetUid === 'string' ? body.targetUid.trim() : '';
  const action = typeof body.action === 'string' ? body.action.trim() : '';
  const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 300) : '';
  const warningCountOverride =
    typeof body.warningCount === 'number' && Number.isFinite(body.warningCount)
      ? Math.max(0, Math.min(10, Math.floor(body.warningCount)))
      : 0;

  if (!isValidUuid(targetUid)) {
    return jsonResponse({ code: 'invalid_user', error: 'Provide a valid targetUid.' }, 400, cors);
  }
  if (
    action !== 'ban' &&
    action !== 'unban' &&
    action !== 'reset_warnings' &&
    action !== 'force_logout'
  ) {
    return jsonResponse(
      {
        code: 'invalid_action',
        error: 'action must be "ban", "unban", "reset_warnings", or "force_logout".',
      },
      400,
      cors
    );
  }
  if ((action === 'ban' || action === 'force_logout') && targetUid === admin.uid) {
    return jsonResponse(
      {
        code: 'invalid_request',
        error: 'You cannot ban or force-logout your own administrator account.',
      },
      400,
      cors
    );
  }

  try {
    const [targetRes, settingsRes] = await Promise.all([
      fetch(
        `${admin.supabaseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(targetUid)}&select=id,email,phone_number,display_name,role,banned,is_disabled,warning_count,ban_reason&limit=1`,
        { headers: supabaseServiceHeaders(admin.serviceRoleKey) }
      ),
      fetch(
        `${admin.supabaseUrl}/rest/v1/site_settings?id=eq.main&select=branding&limit=1`,
        { headers: supabaseServiceHeaders(admin.serviceRoleKey) }
      ),
    ]);
    const targetRows = targetRes.ok ? ((await targetRes.json()) as DbRow[]) : [];
    const targetProfile = targetRows[0];
    if (!targetProfile) {
      return jsonResponse({ code: 'user_not_found', error: 'User profile not found.' }, 404, cors);
    }

    const settingsRows = settingsRes.ok
      ? ((await settingsRes.json()) as Array<Record<string, unknown>>)
      : [];
    const branding =
      settingsRows[0]?.branding && typeof settingsRows[0].branding === 'object'
        ? (settingsRows[0].branding as Record<string, unknown>)
        : null;
    const roleDirectory =
      branding?.roleDirectory && typeof branding.roleDirectory === 'object'
        ? (branding.roleDirectory as Record<string, unknown>)
        : null;
    const actorTier = resolveServerRoleTier({
      uid: admin.uid,
      dbRole: admin.profile?.role,
      roleDirectory,
    });
    const targetTier = resolveServerRoleTier({
      uid: targetUid,
      dbRole: String(targetProfile.role ?? 'listener'),
      roleDirectory,
    });
    if (targetUid !== admin.uid && getServerRoleRank(actorTier) <= getServerRoleRank(targetTier)) {
      return jsonResponse(
        {
          code: 'forbidden_hierarchy',
          error: 'You cannot moderate a user with an equal or higher role.',
        },
        403,
        cors
      );
    }

    const targetLabel = String(
      targetProfile.email || targetProfile.phone_number || targetProfile.display_name || targetUid
    );
    const nowIso = new Date().toISOString();

    let nextBanned = Boolean(targetProfile.banned);
    let nextWarningCount =
      typeof targetProfile.warning_count === 'number' ? targetProfile.warning_count : 0;
    let clearedActiveDevice = false;
    let auditAction = 'user_force_logout';
    let sessionEventType = 'admin_force_logout';
    let summary = '';
    const profileUpdate: Record<string, unknown> = { updated_at: nowIso };

    if (action === 'ban') {
      const nextBanReason = reason || 'Banned by administrator.';
      nextBanned = true;
      profileUpdate.banned = true;
      profileUpdate.is_disabled = true;
      profileUpdate.banned_at = nowIso;
      profileUpdate.ban_reason = nextBanReason;
      clearedActiveDevice = true;
      auditAction = 'user_ban';
      sessionEventType = 'admin_ban';
      summary = `Banned user ${targetLabel}: ${nextBanReason}`;
    } else if (action === 'unban') {
      nextBanned = false;
      nextWarningCount = Math.min(2, warningCountOverride);
      profileUpdate.banned = false;
      profileUpdate.is_disabled = false;
      profileUpdate.banned_at = null;
      profileUpdate.ban_reason = null;
      profileUpdate.warning_count = nextWarningCount;
      auditAction = 'user_unban';
      sessionEventType = 'admin_unban';
      summary = `Unbanned user ${targetLabel}${reason ? `: ${reason}` : ''}`;
    } else if (action === 'reset_warnings') {
      nextWarningCount = warningCountOverride;
      profileUpdate.warning_count = nextWarningCount;
      auditAction = 'user_warnings_reset';
      sessionEventType = 'admin_reset_warnings';
      summary = `Set warnings for ${targetLabel} to ${nextWarningCount}${reason ? `: ${reason}` : ''}`;
    } else {
      clearedActiveDevice = true;
      auditAction = 'user_force_logout';
      sessionEventType = 'admin_force_logout';
      summary = `Forced logout on all devices for ${targetLabel}${reason ? `: ${reason}` : ''}`;
    }

    const updateRes = await fetch(
      `${admin.supabaseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(targetUid)}`,
      {
        method: 'PATCH',
        headers: supabaseServiceHeaders(admin.serviceRoleKey, {
          'Content-Type': 'application/json',
          Prefer: 'return=minimal',
        }),
        body: JSON.stringify(profileUpdate),
      }
    );
    if (!updateRes.ok) {
      throw new Error('Failed to update target user profile.');
    }

    if (clearedActiveDevice) {
      const revokedToken = `revoked_${crypto.randomUUID()}`;
      await fetch(`${admin.supabaseUrl}/rest/v1/sessions?on_conflict=user_id`, {
        method: 'POST',
        headers: supabaseServiceHeaders(admin.serviceRoleKey, {
          'Content-Type': 'application/json',
          Prefer: 'resolution=merge-duplicates,return=minimal',
        }),
        body: JSON.stringify({
          user_id: targetUid,
          session_id: revokedToken,
          device_info: { label: 'Revoked by admin' },
          updated_at: nowIso,
        }),
      });
    } else if (action === 'unban') {
      await fetch(
        `${admin.supabaseUrl}/rest/v1/sessions?user_id=eq.${encodeURIComponent(targetUid)}`,
        {
          method: 'DELETE',
          headers: supabaseServiceHeaders(admin.serviceRoleKey),
        }
      ).catch(() => undefined);
    }

    // Best-effort Auth ban/unban via Supabase Admin Auth API
    if (action === 'ban' || action === 'unban') {
      try {
        await fetch(
          `${admin.supabaseUrl}/auth/v1/admin/users/${encodeURIComponent(targetUid)}`,
          {
            method: 'PUT',
            headers: supabaseServiceHeaders(admin.serviceRoleKey, {
              'Content-Type': 'application/json',
            }),
            body: JSON.stringify({
              ban_duration: action === 'ban' ? '876000h' : 'none',
            }),
          }
        );
      } catch {
        // Best-effort auth ban sync
      }
    }

    await Promise.all([
      fetch(`${admin.supabaseUrl}/rest/v1/session_logs`, {
        method: 'POST',
        headers: supabaseServiceHeaders(admin.serviceRoleKey, {
          'Content-Type': 'application/json',
          Prefer: 'return=minimal',
        }),
        body: JSON.stringify({
          user_id: targetUid,
          device_id: null,
          device_info: null,
          event_type: sessionEventType,
          warning_count_after: nextWarningCount,
          banned_after: nextBanned,
          note: summary,
        }),
      }),
      writeEdgeAuditLog(admin.supabaseUrl, admin.serviceRoleKey, {
        adminId: admin.uid,
        adminEmail: admin.email,
        action: auditAction,
        target: 'profiles',
        targetId: targetUid,
        summary,
        details: {
          action,
          reason: reason || null,
          banned: nextBanned,
          warningCount: nextWarningCount,
        },
      }),
    ]);

    return jsonResponse(
      {
        ok: true,
        action,
        targetUid,
        banned: nextBanned,
        warningCount: nextWarningCount,
        clearedActiveDevice,
        summary,
      },
      200,
      cors
    );
  } catch {
    return jsonResponse(
      { code: 'internal_error', error: 'Unable to apply admin session action right now.' },
      500,
      cors
    );
  }
}

async function deleteAllTableRowsEdge(
  supabaseUrl: string,
  serviceRoleKey: string,
  table: string,
  idColumn = 'id',
  extraFilter = ''
): Promise<number> {
  const filter = `${idColumn}=not.is.null${extraFilter ? `&${extraFilter}` : ''}`;
  const res = await fetch(`${supabaseUrl}/rest/v1/${table}?${filter}`, {
    method: 'DELETE',
    headers: supabaseServiceHeaders(serviceRoleKey, {
      Prefer: 'return=representation',
    }),
  });
  if (!res.ok) return 0;
  try {
    const rows = (await res.json()) as unknown[];
    return Array.isArray(rows) ? rows.length : 0;
  } catch {
    return 0;
  }
}

async function handleAdminCmsEdge(
  request: Request,
  env: UniversalEdgeEnv,
  cors: Record<string, string>
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse(
      { code: 'method_not_allowed', error: 'Use POST /api/admin/cms.' },
      405,
      cors
    );
  }
  const admin = await requireEdgeAdmin(request, env, cors);
  if (!admin.ok) return admin.response;

  let body: { action?: unknown; payload?: unknown };
  try {
    body = (await request.json()) as { action?: unknown; payload?: unknown };
  } catch {
    return jsonResponse({ code: 'invalid_body', error: 'Invalid JSON request body.' }, 400, cors);
  }

  const action = typeof body.action === 'string' ? body.action.trim() : '';
  const payload =
    body.payload && typeof body.payload === 'object'
      ? (body.payload as Record<string, unknown>)
      : {};
  const nowIso = new Date().toISOString();

  try {
    const roleDirRes = await fetch(
      `${admin.supabaseUrl}/rest/v1/site_settings?id=eq.main&select=branding&limit=1`,
      { headers: supabaseServiceHeaders(admin.serviceRoleKey) }
    );
    let actorRoleDirectory: Record<string, unknown> | null = null;
    if (roleDirRes.ok) {
      const rows = (await roleDirRes.json()) as Array<{ branding?: Record<string, unknown> }>;
      const branding = rows[0]?.branding;
      if (branding?.roleDirectory && typeof branding.roleDirectory === 'object') {
        actorRoleDirectory = branding.roleDirectory as Record<string, unknown>;
      }
    }
    const actorTier = resolveServerRoleTier({
      uid: admin.uid,
      dbRole: admin.profile.role,
      roleDirectory: actorRoleDirectory,
    });
    if (!canActorRunCmsAction(action, actorTier)) {
      return jsonResponse(
        {
          code: 'forbidden_tier',
          error: 'Only Chief (Owner) can run permanent deletes or platform reset actions.',
        },
        403,
        cors
      );
    }

    const syncStoryEpisodeCountEdge = async (storyId: string): Promise<void> => {
      const countRes = await fetch(
        `${admin.supabaseUrl}/rest/v1/episodes?story_id=eq.${encodeURIComponent(storyId)}&is_deleted=eq.false&select=id`,
        { headers: supabaseServiceHeaders(admin.serviceRoleKey) }
      );
      if (!countRes.ok) return;
      const rows = (await countRes.json()) as unknown[];
      const epCount = Array.isArray(rows) ? rows.length : 0;
      await fetch(`${admin.supabaseUrl}/rest/v1/stories?id=eq.${encodeURIComponent(storyId)}`, {
        method: 'PATCH',
        headers: supabaseServiceHeaders(admin.serviceRoleKey, {
          'Content-Type': 'application/json',
          Prefer: 'return=minimal',
        }),
        body: JSON.stringify({ episode_count: epCount, updated_at: nowIso }),
      });
    };

    if (action === 'story_create' || action === 'story_update') {
      const isEdit = action === 'story_update';
      const parsed = sanitizeStoryPayload(payload, { isEdit, actorUid: admin.uid, nowIso });
      if (!parsed.ok) {
        return jsonResponse({ code: parsed.code, error: parsed.error }, 400, cors);
      }
      const res = await fetch(
        isEdit
          ? `${admin.supabaseUrl}/rest/v1/stories?id=eq.${encodeURIComponent(parsed.id)}`
          : `${admin.supabaseUrl}/rest/v1/stories`,
        {
          method: isEdit ? 'PATCH' : 'POST',
          headers: supabaseServiceHeaders(admin.serviceRoleKey, {
            'Content-Type': 'application/json',
            Prefer: 'return=minimal',
          }),
          body: JSON.stringify(parsed.row),
        }
      );
      if (!res.ok) {
        console.error('[admin/cms] Story save failed:', res.status, await res.text());
        return jsonResponse({ code: 'db_error', error: 'Unable to save story right now.' }, 500, cors);
      }
      await writeEdgeAuditLog(admin.supabaseUrl, admin.serviceRoleKey, {
        adminId: admin.uid,
        adminEmail: admin.email,
        action: isEdit ? 'story_update' : 'story_create',
        target: 'stories',
        targetId: parsed.id,
        summary: `${isEdit ? 'Updated' : 'Created'} story "${parsed.title}" (${parsed.visibility})`,
      });
      return jsonResponse({ ok: true, id: parsed.id }, 200, cors);
    }

    if (
      action === 'story_soft_delete' ||
      action === 'story_restore' ||
      action === 'story_hard_delete'
    ) {
      const id = String(payload.id ?? '').trim();
      const title = String(payload.title ?? id).trim().slice(0, 140);
      if (!isValidCmsRecordId(id)) {
        return jsonResponse({ code: 'invalid_id', error: 'Invalid story ID.' }, 400, cors);
      }
      const encId = encodeURIComponent(id);

      if (action === 'story_soft_delete') {
        await fetch(`${admin.supabaseUrl}/rest/v1/stories?id=eq.${encId}`, {
          method: 'PATCH',
          headers: supabaseServiceHeaders(admin.serviceRoleKey, {
            'Content-Type': 'application/json',
            Prefer: 'return=minimal',
          }),
          body: JSON.stringify({
            is_deleted: true,
            visibility: 'archived',
            deleted_at: nowIso,
            deleted_by_uid: admin.uid,
            updated_at: nowIso,
          }),
        });
        await fetch(`${admin.supabaseUrl}/rest/v1/episodes?story_id=eq.${encId}`, {
          method: 'PATCH',
          headers: supabaseServiceHeaders(admin.serviceRoleKey, {
            'Content-Type': 'application/json',
            Prefer: 'return=minimal',
          }),
          body: JSON.stringify({
            is_deleted: true,
            deleted_at: nowIso,
            deleted_by_uid: admin.uid,
          }),
        });
        await writeEdgeAuditLog(admin.supabaseUrl, admin.serviceRoleKey, {
          adminId: admin.uid,
          adminEmail: admin.email,
          action: 'story_soft_delete',
          target: 'stories',
          targetId: id,
          summary: `Moved story "${title}" to Trash (restorable)`,
        });
        return jsonResponse({ ok: true, id }, 200, cors);
      }

      if (action === 'story_restore') {
        await fetch(`${admin.supabaseUrl}/rest/v1/stories?id=eq.${encId}`, {
          method: 'PATCH',
          headers: supabaseServiceHeaders(admin.serviceRoleKey, {
            'Content-Type': 'application/json',
            Prefer: 'return=minimal',
          }),
          body: JSON.stringify({
            is_deleted: false,
            visibility: 'draft',
            deleted_at: null,
            deleted_by_uid: null,
            updated_at: nowIso,
          }),
        });
        await fetch(`${admin.supabaseUrl}/rest/v1/episodes?story_id=eq.${encId}`, {
          method: 'PATCH',
          headers: supabaseServiceHeaders(admin.serviceRoleKey, {
            'Content-Type': 'application/json',
            Prefer: 'return=minimal',
          }),
          body: JSON.stringify({
            is_deleted: false,
            deleted_at: null,
            deleted_by_uid: null,
          }),
        });
        await writeEdgeAuditLog(admin.supabaseUrl, admin.serviceRoleKey, {
          adminId: admin.uid,
          adminEmail: admin.email,
          action: 'story_restore',
          target: 'stories',
          targetId: id,
          summary: `Restored story "${title}" from Trash as draft`,
        });
        return jsonResponse({ ok: true, id }, 200, cors);
      }

      await fetch(`${admin.supabaseUrl}/rest/v1/episodes?story_id=eq.${encId}`, {
        method: 'DELETE',
        headers: supabaseServiceHeaders(admin.serviceRoleKey),
      });
      await fetch(`${admin.supabaseUrl}/rest/v1/stories?id=eq.${encId}`, {
        method: 'DELETE',
        headers: supabaseServiceHeaders(admin.serviceRoleKey),
      });
      await writeEdgeAuditLog(admin.supabaseUrl, admin.serviceRoleKey, {
        adminId: admin.uid,
        adminEmail: admin.email,
        action: 'story_delete',
        target: 'stories',
        targetId: id,
        summary: `Permanently deleted story "${title}"`,
      });
      return jsonResponse({ ok: true, id }, 200, cors);
    }

    if (
      action === 'episode_create' ||
      action === 'episode_update' ||
      action === 'episode_soft_delete' ||
      action === 'episode_restore' ||
      action === 'episode_hard_delete'
    ) {
      if (action === 'episode_create' || action === 'episode_update') {
        const isEdit = action === 'episode_update';
        const storyIdRaw = String(payload.storyId ?? '').trim();
        let storyOwnerUid: string | null = null;
        if (!isEdit && isValidCmsRecordId(storyIdRaw)) {
          const stRes = await fetch(
            `${admin.supabaseUrl}/rest/v1/stories?id=eq.${encodeURIComponent(storyIdRaw)}&select=creator_owner_uid&limit=1`,
            { headers: supabaseServiceHeaders(admin.serviceRoleKey) }
          );
          if (stRes.ok) {
            const stRows = (await stRes.json()) as Array<{ creator_owner_uid?: string }>;
            storyOwnerUid =
              typeof stRows[0]?.creator_owner_uid === 'string' ? stRows[0].creator_owner_uid : null;
          }
        }
        const parsed = sanitizeEpisodePayload(payload, {
          isEdit,
          actorUid: admin.uid,
          storyOwnerUid,
          nowIso,
        });
        if (!parsed.ok) {
          return jsonResponse({ code: parsed.code, error: parsed.error }, 400, cors);
        }
        const fieldUpdates = parsed.fieldUpdates;
        const expectedAudioRevRes = parseStrictNonNegativeRevision(
          payload.expectedAudioRevision,
          'Expected audio revision'
        );
        if (!expectedAudioRevRes.valid) {
          return jsonResponse({ code: expectedAudioRevRes.code, error: expectedAudioRevRes.error }, 400, cors);
        }
        const expectedVideoRevRes = parseStrictNonNegativeRevision(
          payload.expectedVideoRevision,
          'Expected video revision'
        );
        if (!expectedVideoRevRes.valid) {
          return jsonResponse({ code: expectedVideoRevRes.code, error: expectedVideoRevRes.error }, 400, cors);
        }
        if (isEdit && fieldUpdates.updateAudioSlot && !expectedAudioRevRes.present) {
          return jsonResponse(
            {
              code: 'missing_expected_revision',
              error: 'Expected audio revision is required when modifying episode audio.',
            },
            400,
            cors
          );
        }
        if (isEdit && fieldUpdates.updateVideoSlot && !expectedVideoRevRes.present) {
          return jsonResponse(
            {
              code: 'missing_expected_revision',
              error: 'Expected video revision is required when modifying episode video.',
            },
            400,
            cors
          );
        }

        const audioRefObj = fieldUpdates.updateAudioSlot
          ? ((parsed.row.audio_ref as { provider?: string; id?: string; type?: string } | null | undefined) ?? null)
          : null;
        const videoRefObj = fieldUpdates.updateVideoSlot
          ? ((parsed.row.video_media_ref as { provider?: string; id?: string; type?: string } | null | undefined) ?? null)
          : null;
        const hasManagedAudio =
          audioRefObj?.provider === 's3' && typeof audioRefObj.id === 'string' && audioRefObj.id.startsWith('Dhruv-Tales/');
        const hasManagedVideo =
          videoRefObj?.provider === 's3' && typeof videoRefObj.id === 'string' && videoRefObj.id.startsWith('Dhruv-Tales/');
        const hasExpectedOcc =
          expectedAudioRevRes.present ||
          expectedVideoRevRes.present ||
          typeof payload.expectedAudioPath === 'string' ||
          typeof payload.expectedVideoPath === 'string';

        const atomicRes = await fetch(
          `${admin.supabaseUrl}/rest/v1/rpc/save_episode_with_media_atomic`,
          {
            method: 'POST',
            headers: supabaseServiceHeaders(admin.serviceRoleKey, {
              'Content-Type': 'application/json',
            }),
            body: JSON.stringify({
              p_mode: isEdit ? 'update' : 'create',
              p_story_id: parsed.storyId,
              p_episode_id: parsed.id,
              p_actor_uid: admin.uid,
              p_actor_email: admin.email,
              p_actor_is_admin: true,
              p_episode_number: parsed.episodeNumber,
              p_title: parsed.title,
              p_title_hi: String(parsed.row.title_hi ?? parsed.title),
              p_description: String(parsed.row.description ?? ''),
              p_description_hi: String(parsed.row.description_hi ?? parsed.row.description ?? ''),
              p_duration_sec:
                typeof parsed.row.duration_sec === 'number' ? parsed.row.duration_sec : 180,
              p_price_stars: parsed.priceStars,
              p_is_ending: fieldUpdates.isEnding,
              p_choice_point: fieldUpdates.choicePoint,
              p_audio_ref: audioRefObj,
              p_video_ref: videoRefObj,
              p_audio_duration_sec:
                fieldUpdates.updateAudioSlot && typeof parsed.row.audio_duration_sec === 'number'
                  ? parsed.row.audio_duration_sec
                  : null,
              p_video_duration_sec:
                fieldUpdates.updateVideoSlot && typeof parsed.row.video_duration_sec === 'number'
                  ? parsed.row.video_duration_sec
                  : null,
              p_expected_audio_revision: expectedAudioRevRes.value,
              p_expected_video_revision: expectedVideoRevRes.value,
              p_expected_audio_path:
                typeof payload.expectedAudioPath === 'string' ? payload.expectedAudioPath.trim() : null,
              p_expected_video_path:
                typeof payload.expectedVideoPath === 'string' ? payload.expectedVideoPath.trim() : null,
              p_update_audio_slot: fieldUpdates.updateAudioSlot,
              p_update_video_slot: fieldUpdates.updateVideoSlot,
              p_update_choice_point: fieldUpdates.updateChoicePoint,
              p_update_is_ending: fieldUpdates.updateIsEnding,
              p_update_title_hi: fieldUpdates.updateTitleHi,
              p_update_description: fieldUpdates.updateDescription,
              p_update_description_hi: fieldUpdates.updateDescriptionHi,
              p_update_duration_sec: fieldUpdates.updateDurationSec,
              p_update_price_stars: fieldUpdates.updatePriceStars,
              p_update_episode_number: fieldUpdates.updateEpisodeNumber,
            }),
          }
        );

        if (atomicRes.ok) {
          const d = (await atomicRes.json().catch(() => ({}))) as Record<string, unknown>;
          return jsonResponse(
            {
              ok: true,
              id: typeof d.episodeId === 'string' ? d.episodeId : parsed.id,
              mediaCommitted: true,
              audioMediaRevision: d.audioMediaRevision,
              videoMediaRevision: d.videoMediaRevision,
              audioDurationSec: d.audioDurationSec ?? null,
              videoDurationSec: d.videoDurationSec ?? null,
              durationSec: d.durationSec,
              episodeCount: d.episodeCount,
            },
            200,
            cors
          );
        }

        const atomicErrText = await atomicRes.text();
        let atomicPgCode = '';
        let atomicRawMsg = '';
        try {
          const parsedErr = JSON.parse(atomicErrText) as { code?: unknown; message?: unknown; error?: unknown };
          if (typeof parsedErr.code === 'string') atomicPgCode = parsedErr.code;
          if (typeof parsedErr.message === 'string') atomicRawMsg = parsedErr.message;
          else if (typeof parsedErr.error === 'string') atomicRawMsg = parsedErr.error;
        } catch {
          atomicRawMsg = atomicErrText;
        }

        const atomicLower = `${atomicPgCode} ${atomicRawMsg}`.toLowerCase();
        const isMissingAtomicRpc =
          atomicRes.status === 404 ||
          atomicLower.includes('pgrst202') ||
          atomicLower.includes('42883') ||
          atomicLower.includes('could not find the function') ||
          (atomicLower.includes('save_episode_with_media_atomic') && atomicLower.includes('does not exist'));

        if (!isMissingAtomicRpc) {
          if (atomicRawMsg.startsWith('DT_CONFLICT:')) {
            const parts = atomicRawMsg.split(':');
            return jsonResponse(
              {
                code: parts[1] || 'conflict',
                error: parts.slice(2).join(':').trim() || 'Conflict saving episode media.',
              },
              409,
              cors
            );
          }
          if (atomicRawMsg.startsWith('DT_FORBIDDEN:')) {
            const parts = atomicRawMsg.split(':');
            return jsonResponse(
              {
                code: parts[1] || 'forbidden',
                error: parts.slice(2).join(':').trim() || 'Not authorized to save this episode.',
              },
              403,
              cors
            );
          }
          if (atomicRawMsg.startsWith('DT_NOT_FOUND:')) {
            const parts = atomicRawMsg.split(':');
            return jsonResponse(
              {
                code: parts[1] || 'not_found',
                error: parts.slice(2).join(':').trim() || 'Target story, episode, or media not found.',
              },
              404,
              cors
            );
          }
          if (atomicRawMsg.startsWith('DT_INVALID:')) {
            const parts = atomicRawMsg.split(':');
            return jsonResponse(
              {
                code: parts[1] || 'invalid_request',
                error: parts.slice(2).join(':').trim() || 'Invalid episode save payload.',
              },
              400,
              cors
            );
          }
          console.error('[admin/cms] save_episode_with_media_atomic failed:', atomicRes.status, atomicErrText);
          return jsonResponse(
            {
              code: 'atomic_save_failed',
              error: 'Unable to save episode and media safely. No changes were applied.',
            },
            503,
            cors
          );
        }

        if (hasExpectedOcc && (hasManagedAudio || hasManagedVideo)) {
          return jsonResponse(
            {
              code: 'migration_missing',
              error: 'Database migration for atomic episode saving is not installed yet. Existing media was preserved.',
            },
            503,
            cors
          );
        }

        // Pre-migration fallback ONLY when save_episode_with_media_atomic is not installed yet
        const epEndpoint = isEdit
          ? `${admin.supabaseUrl}/rest/v1/episodes?id=eq.${encodeURIComponent(parsed.id)}`
          : `${admin.supabaseUrl}/rest/v1/episodes`;
        const saveEpisodeFetch = (bodyObj: Record<string, unknown>) =>
          fetch(epEndpoint, {
            method: isEdit ? 'PATCH' : 'POST',
            headers: supabaseServiceHeaders(admin.serviceRoleKey, {
              'Content-Type': 'application/json',
              Prefer: 'return=minimal',
            }),
            body: JSON.stringify(bodyObj),
          });
        let res = await saveEpisodeFetch(parsed.row);
        if (!res.ok && res.status === 400) {
          const errText = await res.text();
          const lower = errText.toLowerCase();
          if (
            (lower.includes('audio_duration_sec') || lower.includes('video_duration_sec')) &&
            (lower.includes('does not exist') || lower.includes('schema cache') || lower.includes('pgrst204') || lower.includes('42703'))
          ) {
            const copy = { ...parsed.row };
            delete copy.audio_duration_sec;
            delete copy.video_duration_sec;
            res = await saveEpisodeFetch(copy);
          } else {
            console.error('[admin/cms] Episode save failed:', res.status, errText);
            return jsonResponse(
              { code: 'db_error', error: 'Unable to save episode right now.' },
              500,
              cors
            );
          }
        }
        if (!res.ok) {
          console.error('[admin/cms] Episode save failed:', res.status, await res.text());
          return jsonResponse(
            { code: 'db_error', error: 'Unable to save episode right now.' },
            500,
            cors
          );
        }
        if (!isEdit) {
          await syncStoryEpisodeCountEdge(parsed.storyId);
        }

        await writeEdgeAuditLog(admin.supabaseUrl, admin.serviceRoleKey, {
          adminId: admin.uid,
          adminEmail: admin.email,
          action: isEdit ? 'episode_update' : 'episode_create',
          target: 'episodes',
          targetId: parsed.id,
          summary: `${isEdit ? 'Updated' : 'Created'} Episode ${parsed.episodeNumber} "${parsed.title}" (${parsed.priceStars} stars)`,
        });
        return jsonResponse({ ok: true, id: parsed.id, mediaCommitted: false }, 200, cors);
      }

      const id = String(payload.id ?? '').trim();
      const title = String(payload.title ?? id).trim().slice(0, 160);
      if (!isValidCmsRecordId(id)) {
        return jsonResponse({ code: 'invalid_id', error: 'Invalid episode ID.' }, 400, cors);
      }
      const encId = encodeURIComponent(id);

      const epLookupRes = await fetch(
        `${admin.supabaseUrl}/rest/v1/episodes?id=eq.${encId}&select=story_id&limit=1`,
        { headers: supabaseServiceHeaders(admin.serviceRoleKey) }
      );
      let linkedStoryId = '';
      if (epLookupRes.ok) {
        const epRows = (await epLookupRes.json()) as Array<{ story_id?: string }>;
        linkedStoryId = typeof epRows[0]?.story_id === 'string' ? epRows[0].story_id : '';
      }

      if (action === 'episode_soft_delete') {
        await fetch(`${admin.supabaseUrl}/rest/v1/episodes?id=eq.${encId}`, {
          method: 'PATCH',
          headers: supabaseServiceHeaders(admin.serviceRoleKey, {
            'Content-Type': 'application/json',
            Prefer: 'return=minimal',
          }),
          body: JSON.stringify({
            is_deleted: true,
            deleted_at: nowIso,
            deleted_by_uid: admin.uid,
          }),
        });
        if (linkedStoryId) await syncStoryEpisodeCountEdge(linkedStoryId);
        await writeEdgeAuditLog(admin.supabaseUrl, admin.serviceRoleKey, {
          adminId: admin.uid,
          adminEmail: admin.email,
          action: 'episode_soft_delete',
          target: 'episodes',
          targetId: id,
          summary: `Moved episode "${title}" to Trash (restorable)`,
        });
        return jsonResponse({ ok: true, id }, 200, cors);
      }

      if (action === 'episode_restore') {
        await fetch(`${admin.supabaseUrl}/rest/v1/episodes?id=eq.${encId}`, {
          method: 'PATCH',
          headers: supabaseServiceHeaders(admin.serviceRoleKey, {
            'Content-Type': 'application/json',
            Prefer: 'return=minimal',
          }),
          body: JSON.stringify({
            is_deleted: false,
            deleted_at: null,
            deleted_by_uid: null,
          }),
        });
        if (linkedStoryId) await syncStoryEpisodeCountEdge(linkedStoryId);
        await writeEdgeAuditLog(admin.supabaseUrl, admin.serviceRoleKey, {
          adminId: admin.uid,
          adminEmail: admin.email,
          action: 'episode_restore',
          target: 'episodes',
          targetId: id,
          summary: `Restored episode "${title}" from Trash`,
        });
        return jsonResponse({ ok: true, id }, 200, cors);
      }

      await fetch(`${admin.supabaseUrl}/rest/v1/episodes?id=eq.${encId}`, {
        method: 'DELETE',
        headers: supabaseServiceHeaders(admin.serviceRoleKey),
      });
      if (linkedStoryId) await syncStoryEpisodeCountEdge(linkedStoryId);
      await writeEdgeAuditLog(admin.supabaseUrl, admin.serviceRoleKey, {
        adminId: admin.uid,
        adminEmail: admin.email,
        action: 'episode_delete',
        target: 'episodes',
        targetId: id,
        summary: `Permanently deleted episode "${title}"`,
      });
      return jsonResponse({ ok: true, id }, 200, cors);
    }

    if (action === 'creator_create' || action === 'creator_update' || action === 'creator_delete') {
      if (action === 'creator_delete') {
        const id = String(payload.id ?? '').trim();
        const name = String(payload.name ?? id).trim().slice(0, 100);
        if (!isValidCmsRecordId(id)) {
          return jsonResponse({ code: 'invalid_id', error: 'Invalid creator ID.' }, 400, cors);
        }
        const encId = encodeURIComponent(id);
        const existingRes = await fetch(
          `${admin.supabaseUrl}/rest/v1/creators?id=eq.${encId}&select=owner_uid&limit=1`,
          { headers: supabaseServiceHeaders(admin.serviceRoleKey) }
        );
        let ownerUid = '';
        if (existingRes.ok) {
          const rows = (await existingRes.json()) as Array<{ owner_uid?: string }>;
          ownerUid = typeof rows[0]?.owner_uid === 'string' ? rows[0].owner_uid.trim() : '';
        }

        const delRes = await fetch(`${admin.supabaseUrl}/rest/v1/creators?id=eq.${encId}`, {
          method: 'DELETE',
          headers: supabaseServiceHeaders(admin.serviceRoleKey),
        });
        if (!delRes.ok) {
          console.error('[admin/cms] Creator delete failed:', delRes.status, await delRes.text());
          return jsonResponse(
            { code: 'db_error', error: 'Unable to delete creator profile right now.' },
            500,
            cors
          );
        }

        let demotedOwner = false;
        if (ownerUid && CMS_UUID_REGEX.test(ownerUid)) {
          const encOwner = encodeURIComponent(ownerUid);
          const remRes = await fetch(
            `${admin.supabaseUrl}/rest/v1/creators?owner_uid=eq.${encOwner}&select=id`,
            { headers: supabaseServiceHeaders(admin.serviceRoleKey) }
          );
          const remRows = remRes.ok ? ((await remRes.json()) as unknown[]) : [{}];
          if (Array.isArray(remRows) && remRows.length === 0) {
            const profRes = await fetch(
              `${admin.supabaseUrl}/rest/v1/profiles?id=eq.${encOwner}&select=role&limit=1`,
              { headers: supabaseServiceHeaders(admin.serviceRoleKey) }
            );
            const profRows = profRes.ok
              ? ((await profRes.json()) as Array<{ role?: string }>)
              : [];
            if (profRows[0]?.role === 'creator') {
              await fetch(
                `${admin.supabaseUrl}/rest/v1/profiles?id=eq.${encOwner}&role=eq.creator`,
                {
                  method: 'PATCH',
                  headers: supabaseServiceHeaders(admin.serviceRoleKey, {
                    'Content-Type': 'application/json',
                    Prefer: 'return=minimal',
                  }),
                  body: JSON.stringify({ role: 'listener', updated_at: nowIso }),
                }
              );

              if (actorRoleDirectory && ownerUid in actorRoleDirectory) {
                const stRes = await fetch(
                  `${admin.supabaseUrl}/rest/v1/site_settings?id=eq.main&select=branding&limit=1`,
                  { headers: supabaseServiceHeaders(admin.serviceRoleKey) }
                );
                if (stRes.ok) {
                  const stRows = (await stRes.json()) as Array<{
                    branding?: Record<string, unknown>;
                  }>;
                  const branding = stRows[0]?.branding;
                  if (branding && typeof branding === 'object') {
                    const nextDir = { ...actorRoleDirectory };
                    delete nextDir[ownerUid];
                    await fetch(`${admin.supabaseUrl}/rest/v1/site_settings?id=eq.main`, {
                      method: 'PATCH',
                      headers: supabaseServiceHeaders(admin.serviceRoleKey, {
                        'Content-Type': 'application/json',
                        Prefer: 'return=minimal',
                      }),
                      body: JSON.stringify({
                        branding: { ...branding, roleDirectory: nextDir },
                        updated_at: nowIso,
                      }),
                    });
                  }
                }
              }
              demotedOwner = true;
            }
          }
        }

        await writeEdgeAuditLog(admin.supabaseUrl, admin.serviceRoleKey, {
          adminId: admin.uid,
          adminEmail: admin.email,
          action: 'creator_delete',
          target: 'creators',
          targetId: id,
          summary: demotedOwner
            ? `Deleted creator profile "${name}" (${id}) and revoked Studio access (demoted owner to Chaska)`
            : `Deleted creator profile "${name}" (${id})`,
        });
        return jsonResponse({ ok: true, id, demotedOwner }, 200, cors);
      }

      const isEdit = action === 'creator_update';
      const parsed = sanitizeCreatorPayload(payload, { isEdit, actorUid: admin.uid });
      if (!parsed.ok) {
        return jsonResponse({ code: parsed.code, error: parsed.error }, 400, cors);
      }
      const res = await fetch(
        isEdit
          ? `${admin.supabaseUrl}/rest/v1/creators?id=eq.${encodeURIComponent(parsed.id)}`
          : `${admin.supabaseUrl}/rest/v1/creators`,
        {
          method: isEdit ? 'PATCH' : 'POST',
          headers: supabaseServiceHeaders(admin.serviceRoleKey, {
            'Content-Type': 'application/json',
            Prefer: 'return=minimal',
          }),
          body: JSON.stringify(parsed.row),
        }
      );
      if (!res.ok) {
        console.error('[admin/cms] Creator save failed:', res.status, await res.text());
        return jsonResponse(
          { code: 'db_error', error: 'Unable to save creator profile right now.' },
          500,
          cors
        );
      }
      await writeEdgeAuditLog(admin.supabaseUrl, admin.serviceRoleKey, {
        adminId: admin.uid,
        adminEmail: admin.email,
        action: isEdit ? 'creator_update' : 'creator_create',
        target: 'creators',
        targetId: parsed.id,
        summary: `${isEdit ? 'Updated' : 'Created'} creator "${parsed.name}" (${parsed.handle})`,
      });
      return jsonResponse({ ok: true, id: parsed.id }, 200, cors);
    }

    if (action === 'user_update') {
      const parsed = sanitizeUserProfileAdminUpdatePayload(payload, { nowIso });
      if (!parsed.ok) {
        return jsonResponse({ code: parsed.code, error: parsed.error }, 400, cors);
      }
      const res = await fetch(
        `${admin.supabaseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(parsed.targetUid)}`,
        {
          method: 'PATCH',
          headers: supabaseServiceHeaders(admin.serviceRoleKey, {
            'Content-Type': 'application/json',
            Prefer: 'return=minimal',
          }),
          body: JSON.stringify(parsed.row),
        }
      );
      if (!res.ok) {
        console.error('[admin/cms] User profile update failed:', res.status, await res.text());
        return jsonResponse(
          { code: 'db_error', error: 'Unable to update user profile right now.' },
          500,
          cors
        );
      }
      await writeEdgeAuditLog(admin.supabaseUrl, admin.serviceRoleKey, {
        adminId: admin.uid,
        adminEmail: admin.email,
        action: 'user_profile_admin_update',
        target: 'profiles',
        targetId: parsed.targetUid,
        summary: `Updated user profile (${parsed.targetUid}) displayName to "${parsed.displayName}"`,
      });
      return jsonResponse({ ok: true, uid: parsed.targetUid }, 200, cors);
    }

    if (action === 'audit_logs_clear') {
      const phrase = typeof payload.confirmPhrase === 'string' ? payload.confirmPhrase : '';
      if (!validateResetConfirmation('audit_logs_clear', phrase)) {
        return jsonResponse(
          { code: 'confirmation_required', error: 'Type CLEAR to confirm clearing audit logs.' },
          400,
          cors
        );
      }
      const deleted = await deleteAllTableRowsEdge(
        admin.supabaseUrl,
        admin.serviceRoleKey,
        'audit_logs'
      );
      return jsonResponse({ ok: true, deleted }, 200, cors);
    }

    if (action === 'fresh_launch_reset') {
      const phrase = typeof payload.confirmPhrase === 'string' ? payload.confirmPhrase : '';
      if (!validateResetConfirmation('fresh_launch_reset', phrase)) {
        return jsonResponse(
          { code: 'confirmation_required', error: 'Type RESET to confirm fresh launch reset.' },
          400,
          cors
        );
      }
      const opts = (payload.options ?? {}) as Partial<FreshLaunchResetOptions>;
      const deletedByCollection: Record<string, number> = {};

      if (opts.clearCatalog) {
        deletedByCollection.episodes = await deleteAllTableRowsEdge(
          admin.supabaseUrl,
          admin.serviceRoleKey,
          'episodes'
        );
        deletedByCollection.stories = await deleteAllTableRowsEdge(
          admin.supabaseUrl,
          admin.serviceRoleKey,
          'stories'
        );
        deletedByCollection.creators = await deleteAllTableRowsEdge(
          admin.supabaseUrl,
          admin.serviceRoleKey,
          'creators'
        );
      }
      if (opts.clearEconomyRecords) {
        deletedByCollection.unlocks = await deleteAllTableRowsEdge(
          admin.supabaseUrl,
          admin.serviceRoleKey,
          'unlocks'
        );
        deletedByCollection.transactions = await deleteAllTableRowsEdge(
          admin.supabaseUrl,
          admin.serviceRoleKey,
          'transactions'
        );
        await fetch(`${admin.supabaseUrl}/rest/v1/wallets?user_id=not.is.null`, {
          method: 'PATCH',
          headers: supabaseServiceHeaders(admin.serviceRoleKey, {
            'Content-Type': 'application/json',
            Prefer: 'return=minimal',
          }),
          body: JSON.stringify({
            stars: 0,
            lifetime_purchased: 0,
            lifetime_spent: 0,
            updated_at: nowIso,
          }),
        });
      }
      if (opts.clearUserActivity) {
        for (const tbl of [
          'listening_history',
          'bookmarks',
          'daily_unlocks',
          'story_choices',
          'creator_requests',
          'session_logs',
        ]) {
          deletedByCollection[tbl] = await deleteAllTableRowsEdge(
            admin.supabaseUrl,
            admin.serviceRoleKey,
            tbl
          );
        }
      }
      if (opts.clearAuditLogs) {
        deletedByCollection.audit_logs = await deleteAllTableRowsEdge(
          admin.supabaseUrl,
          admin.serviceRoleKey,
          'audit_logs'
        );
      }
      let siteSettingsReset = false;
      if (opts.resetSiteSettings) {
        const clean = sanitizeSiteSettings(DEFAULT_SITE_SETTINGS);
        await fetch(`${admin.supabaseUrl}/rest/v1/site_settings?on_conflict=id`, {
          method: 'POST',
          headers: supabaseServiceHeaders(admin.serviceRoleKey, {
            'Content-Type': 'application/json',
            Prefer: 'resolution=merge-duplicates,return=minimal',
          }),
          body: JSON.stringify({
            id: 'main',
            branding: clean.branding,
            footer: clean.footer,
            hero_banners: clean.heroBanners,
            homepage_sections: clean.homepageSections,
            languages: clean.languages,
            default_language: clean.defaultLanguage,
            legal_pages: clean.legalPages,
            updated_by_uid: admin.uid,
            updated_at: nowIso,
          }),
        });
        siteSettingsReset = true;
      }

      const totalDeleted = Object.values(deletedByCollection).reduce((sum, n) => sum + n, 0);
      return jsonResponse(
        { ok: true, totalDeleted, deletedByCollection, siteSettingsReset },
        200,
        cors
      );
    }

    if (action === 'site_settings_save') {
      const sanitized = sanitizeSiteSettings(payload.settings);
      const summary =
        typeof payload.summary === 'string' && payload.summary.trim()
          ? payload.summary.trim().slice(0, 300)
          : 'Updated site settings';
      const upsertRes = await fetch(`${admin.supabaseUrl}/rest/v1/site_settings?on_conflict=id`, {
        method: 'POST',
        headers: supabaseServiceHeaders(admin.serviceRoleKey, {
          'Content-Type': 'application/json',
          Prefer: 'resolution=merge-duplicates,return=minimal',
        }),
        body: JSON.stringify({
          id: 'main',
          branding: sanitized.branding,
          footer: sanitized.footer,
          hero_banners: sanitized.heroBanners,
          homepage_sections: sanitized.homepageSections,
          languages: sanitized.languages,
          default_language: sanitized.defaultLanguage,
          legal_pages: sanitized.legalPages,
          updated_by_uid: admin.uid,
          updated_at: nowIso,
        }),
      });
      if (!upsertRes.ok) {
        return jsonResponse({ code: 'db_error', error: 'Unable to save site settings.' }, 500, cors);
      }
      await writeEdgeAuditLog(admin.supabaseUrl, admin.serviceRoleKey, {
        adminId: admin.uid,
        adminEmail: admin.email,
        action: 'site_settings_update',
        target: 'site_settings',
        targetId: 'main',
        summary,
      });
      return jsonResponse(
        {
          ok: true,
          settings: {
            ...sanitized,
            updatedAt: Date.now(),
            updatedByUid: admin.uid,
          },
        },
        200,
        cors
      );
    }

    return jsonResponse(
      { code: 'unknown_action', error: `Unsupported CMS action "${action}".` },
      400,
      cors
    );
  } catch (err) {
    console.error('[admin/cms] Unexpected error:', err);
    return jsonResponse(
      { code: 'internal_error', error: 'Unable to complete admin CMS operation right now.' },
      500,
      cors
    );
  }
}

const ANALYTICS_MAX_SCAN_ROWS = 10000;

async function fetchRestRowsEdge(
  supabaseUrl: string,
  serviceRoleKey: string,
  pathWithQuery: string
): Promise<DbRow[]> {
  const res = await fetch(`${supabaseUrl}/rest/v1/${pathWithQuery}`, {
    headers: supabaseServiceHeaders(serviceRoleKey),
  });
  if (!res.ok) {
    throw new Error(`Supabase query failed (${res.status})`);
  }
  const data = (await res.json()) as unknown;
  return Array.isArray(data) ? (data as DbRow[]) : [];
}

async function handleAdminAnalyticsEdge(
  request: Request,
  url: URL,
  env: UniversalEdgeEnv,
  cors: Record<string, string>
): Promise<Response> {
  if (request.method !== 'GET') {
    return jsonResponse(
      { code: 'method_not_allowed', error: 'Use GET /api/admin/analytics.' },
      405,
      { ...cors, Allow: 'GET' }
    );
  }

  const admin = await requireEdgeAdmin(request, env, cors);
  if (!admin.ok) return admin.response;

  const rawRange = (url.searchParams.get('range') ?? '').trim();
  const preset: AnalyticsDateRangePreset =
    rawRange === '7d' ||
    rawRange === '30d' ||
    rawRange === '90d' ||
    rawRange === 'all' ||
    rawRange === 'custom'
      ? rawRange
      : '30d';

  const rawGranularity = (url.searchParams.get('granularity') ?? '').trim();
  const granularity: AnalyticsTimeGranularity =
    rawGranularity === 'daily' || rawGranularity === 'weekly' || rawGranularity === 'monthly'
      ? rawGranularity
      : preset === '90d' || preset === 'all'
        ? 'weekly'
        : 'daily';

  const fromParam = (url.searchParams.get('from') ?? '').trim();
  const toParam = (url.searchParams.get('to') ?? '').trim();
  const customStartMs = fromParam ? Date.parse(fromParam) : null;
  const customEndMs = toParam ? Date.parse(`${toParam}T23:59:59.999Z`) : null;
  const nowMs = Date.now();
  const { startMs, endMs } = resolveDateRangeBounds(preset, nowMs, customStartMs, customEndMs);

  const userIdParam = (url.searchParams.get('userId') ?? '').trim();

  try {
    if (userIdParam) {
      if (!isValidUuid(userIdParam)) {
        return jsonResponse({ code: 'invalid_user', error: 'Provide a valid userId.' }, 400, cors);
      }
      const encUid = encodeURIComponent(userIdParam);
      const profileCols =
        'id,email,phone_number,display_name,avatar_initials,role,banned,is_disabled,warning_count,ban_reason,last_seen,created_at';
      const sessionCols = 'user_id,session_id,device_info,updated_at';
      const walletCols = 'user_id,stars,lifetime_purchased,lifetime_spent,updated_at';
      const txCols =
        'id,user_id,type,stars,balance_after,episode_id,story_id,creator_id,note,created_at';
      const histCols =
        'id,user_id,story_id,story_owner_uid,episode_id,episode_number,position_sec,duration_sec,completed,updated_at';
      const sessLogCols =
        'id,user_id,device_id,device_info,event_type,warning_count_after,banned_after,note,created_at';
      const storyCols =
        'id,title,title_hi,genre_id,language,creator_id,creator_name,total_plays,episode_count,visibility,is_deleted,price_override_coins';
      const episodeCols = 'id,story_id,episode_number,title,title_hi,duration_sec,price_stars,is_deleted';

      const [profileRows, sessionRows, walletRows, txRows, histRows, sessLogRows] =
        await Promise.all([
          fetchRestRowsEdge(
            admin.supabaseUrl,
            admin.serviceRoleKey,
            `profiles?id=eq.${encUid}&select=${profileCols}&limit=1`
          ),
          fetchRestRowsEdge(
            admin.supabaseUrl,
            admin.serviceRoleKey,
            `sessions?user_id=eq.${encUid}&select=${sessionCols}&limit=1`
          ),
          fetchRestRowsEdge(
            admin.supabaseUrl,
            admin.serviceRoleKey,
            `wallets?user_id=eq.${encUid}&select=${walletCols}&limit=1`
          ),
          fetchRestRowsEdge(
            admin.supabaseUrl,
            admin.serviceRoleKey,
            `transactions?user_id=eq.${encUid}&select=${txCols}&order=created_at.desc&limit=1000`
          ),
          fetchRestRowsEdge(
            admin.supabaseUrl,
            admin.serviceRoleKey,
            `listening_history?user_id=eq.${encUid}&select=${histCols}&order=updated_at.desc&limit=1000`
          ),
          fetchRestRowsEdge(
            admin.supabaseUrl,
            admin.serviceRoleKey,
            `session_logs?user_id=eq.${encUid}&select=${sessLogCols}&order=created_at.desc&limit=200`
          ),
        ]);

      if (profileRows.length === 0) {
        return jsonResponse({ code: 'user_not_found', error: 'User profile not found.' }, 404, cors);
      }

      const transactions = txRows.map(mapTransactionRow);
      const history = histRows.map(mapListeningHistoryRow);

      const storyIdSet = new Set<string>();
      const episodeIdSet = new Set<string>();
      for (const tx of transactions) {
        if (tx.storyId) storyIdSet.add(tx.storyId);
        if (tx.episodeId) episodeIdSet.add(tx.episodeId);
      }
      for (const entry of history) {
        if (entry.storyId) storyIdSet.add(entry.storyId);
        if (entry.episodeId) episodeIdSet.add(entry.episodeId);
      }

      const buildInChunks = (ids: string[], size = 50): string[] => {
        const encodedChunks: string[] = [];
        for (let i = 0; i < ids.length; i += size) {
          const slice = ids.slice(i, i + size);
          const list = slice
            .map((id) => `"${id.replace(/["\\]/g, '')}"`)
            .join(',');
          encodedChunks.push(encodeURIComponent(`(${list})`));
        }
        return encodedChunks;
      };

      const [storyChunks, episodeChunks] = await Promise.all([
        Promise.all(
          buildInChunks(Array.from(storyIdSet)).map((inExpr) =>
            fetchRestRowsEdge(
              admin.supabaseUrl,
              admin.serviceRoleKey,
              `stories?id=in.${inExpr}&select=${storyCols}`
            )
          )
        ),
        Promise.all(
          buildInChunks(Array.from(episodeIdSet)).map((inExpr) =>
            fetchRestRowsEdge(
              admin.supabaseUrl,
              admin.serviceRoleKey,
              `episodes?id=in.${inExpr}&select=${episodeCols}`
            )
          )
        ),
      ]);

      const storyRows = storyChunks.flat();
      const episodeRows = episodeChunks.flat();

      const user = mapProfileRow(profileRows[0], sessionRows[0] ?? null);
      const wallet = mapWalletRow(userIdParam, walletRows[0] ?? null);
      const detail = computePerUserAnalytics({
        user,
        wallet,
        transactions,
        history,
        sessions: sessLogRows.map(mapSessionLogRow) as SessionLogEntry[],
        stories: storyRows.map(mapStoryRow),
        episodes: episodeRows.map(mapEpisodeRow),
        startMs,
        endMs,
      });

      return jsonResponse({ ok: true, userDetail: detail }, 200, cors);
    }

    // 1. Primary path: PostgreSQL aggregation RPC (zero 10k-row scan cap!)
    let rpcReport: ReturnType<typeof mapRpcAnalyticsSummaryToReport> | null = null;
    try {
      const rpcRes = await fetch(
        `${admin.supabaseUrl}/rest/v1/rpc/get_admin_analytics_summary`,
        {
          method: 'POST',
          headers: supabaseServiceHeaders(admin.serviceRoleKey, {
            'Content-Type': 'application/json',
          }),
          body: JSON.stringify({
            p_start_at: startMs !== null ? new Date(startMs).toISOString() : null,
            p_end_at: endMs !== null ? new Date(endMs).toISOString() : null,
            p_granularity: granularity,
          }),
        }
      );

      if (rpcRes?.ok) {
        const rpcData = (await rpcRes.json()) as unknown;
        if (rpcData && typeof rpcData === 'object' && !Array.isArray(rpcData)) {
          rpcReport = mapRpcAnalyticsSummaryToReport({
            payload: rpcData as Record<string, unknown>,
            preset,
            granularity,
            startMs,
            endMs,
            nowMs,
          });
        }
      }
    } catch {
      rpcReport = null;
    }

    if (rpcReport) {
      return jsonResponse({ ok: true, report: rpcReport, engine: 'postgres_rpc' }, 200, cors);
    }

    // 2. Fallback path (when Phase 2 SQL migration has not yet been applied): explicit-column scan
    const txCols = 'id,user_id,type,stars,balance_after,amount_inr,episode_id,story_id,creator_id,note,created_at';
    const histCols = 'id,user_id,story_id,story_owner_uid,episode_id,episode_number,position_sec,duration_sec,completed,updated_at';
    const txFilters = [`select=${txCols}`, 'order=created_at.desc', `limit=${ANALYTICS_MAX_SCAN_ROWS}`];
    const histFilters = [`select=${histCols}`, 'order=updated_at.desc', `limit=${ANALYTICS_MAX_SCAN_ROWS}`];
    if (startMs !== null) {
      const startIso = encodeURIComponent(new Date(startMs).toISOString());
      txFilters.push(`created_at=gte.${startIso}`);
      histFilters.push(`updated_at=gte.${startIso}`);
    }
    if (endMs !== null) {
      const endIso = encodeURIComponent(new Date(endMs).toISOString());
      txFilters.push(`created_at=lte.${endIso}`);
      histFilters.push(`updated_at=lte.${endIso}`);
    }

    const [
      txRows,
      histRows,
      walletRows,
      profileRows,
      sessionRows,
      storyRows,
      episodeRows,
      creatorRows,
      categoryRows,
    ] = await Promise.all([
      fetchRestRowsEdge(admin.supabaseUrl, admin.serviceRoleKey, `transactions?${txFilters.join('&')}`),
      fetchRestRowsEdge(admin.supabaseUrl, admin.serviceRoleKey, `listening_history?${histFilters.join('&')}`),
      fetchRestRowsEdge(admin.supabaseUrl, admin.serviceRoleKey, 'wallets?select=user_id,stars,lifetime_purchased,lifetime_spent,updated_at'),
      fetchRestRowsEdge(admin.supabaseUrl, admin.serviceRoleKey, 'profiles?select=id,email,phone_number,display_name,avatar_initials,role,banned,is_disabled,warning_count,ban_reason,last_seen,created_at'),
      fetchRestRowsEdge(admin.supabaseUrl, admin.serviceRoleKey, 'sessions?select=user_id,session_id,device_info,updated_at'),
      fetchRestRowsEdge(admin.supabaseUrl, admin.serviceRoleKey, 'stories?select=id,title,title_hi,genre_id,language,creator_id,creator_name,total_plays,episode_count,visibility,is_deleted,price_override_coins'),
      fetchRestRowsEdge(admin.supabaseUrl, admin.serviceRoleKey, 'episodes?select=id,story_id,episode_number,title,title_hi,duration_sec,price_stars,is_deleted'),
      fetchRestRowsEdge(admin.supabaseUrl, admin.serviceRoleKey, 'creators?select=id,owner_uid,name,handle,language,followers_count,stories_count,verified'),
      fetchRestRowsEdge(admin.supabaseUrl, admin.serviceRoleKey, 'categories?select=id,slug,name_en,name_hi,accent_hex,sort_order,is_active'),
    ]);

    const sessionsByUser = new Map<string, DbRow>();
    for (const s of sessionRows) {
      if (typeof s.user_id === 'string') sessionsByUser.set(s.user_id, s);
    }

    const transactions: CoinTransaction[] = txRows.map(mapTransactionRow);
    const history: ListeningHistoryEntry[] = histRows.map(mapListeningHistoryRow);
    const wallets: CoinWallet[] = walletRows.map((row) =>
      mapWalletRow(String(row.user_id ?? ''), row)
    );
    const users: UserProfile[] = profileRows.map((row) =>
      mapProfileRow(row, sessionsByUser.get(String(row.id ?? '')) ?? null)
    );
    const stories: Story[] = storyRows.map(mapStoryRow);
    const episodes: Episode[] = episodeRows.map(mapEpisodeRow);
    const creators: Creator[] = creatorRows.map(mapCreatorRow);
    const categories: Category[] = categoryRows.map(mapCategoryRow);

    const report = computeAdminAnalyticsReport({
      source: 'server',
      transactions,
      history,
      wallets,
      users,
      stories,
      episodes,
      creators,
      categories,
      preset,
      granularity,
      customStartMs: startMs,
      customEndMs: endMs,
      nowMs,
      pagination: {
        transactionsScanned: transactions.length,
        historyScanned: history.length,
        truncated:
          transactions.length >= ANALYTICS_MAX_SCAN_ROWS ||
          history.length >= ANALYTICS_MAX_SCAN_ROWS,
      },
    });

    return jsonResponse({ ok: true, report, engine: 'fallback_scan' }, 200, cors);
  } catch (err) {
    console.error('[admin/analytics] Unexpected error:', err);
    return jsonResponse(
      { code: 'internal_error', error: 'Unable to compute analytics right now.' },
      500,
      cors
    );
  }
}

function handleCoinsPurchaseDisabledEdge(cors: Record<string, string>): Response {
  return jsonResponse(
    {
      code: 'demo_payments_disabled',
      error: 'Demo purchases are disabled. Please complete payment via Razorpay Checkout.',
    },
    410,
    cors
  );
}

async function handleTranslateEdge(
  request: Request,
  env: UniversalEdgeEnv,
  cors: Record<string, string>
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse(
      { code: 'method_not_allowed', error: 'Use POST /api/translate.' },
      405,
      { ...cors, Allow: 'POST' }
    );
  }

  const auth = await verifySupabaseJwtEdge(request.headers.get('authorization'), env);
  if (!auth.ok) {
    return jsonResponse(
      {
        code: auth.code,
        error: auth.message,
        ...(auth.banReason ? { banReason: auth.banReason } : {}),
      },
      auth.status,
      cors
    );
  }

  let body: unknown = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }

  const parsed = validateTranslateInput(body);
  if (!parsed.ok) {
    return jsonResponse({ code: 'invalid_input', error: parsed.error }, 400, cors);
  }

  try {
    const result = await translateEnHiText(parsed.value);
    return jsonResponse(
      {
        ok: true,
        translatedText: result.translatedText,
        provider: result.provider,
      },
      200,
      cors
    );
  } catch (err) {
    console.error('[translate] Translation error:', err);
    return jsonResponse(
      {
        code: 'translation_failed',
        error: sanitizePublicErrorMessage(err, 'Unable to translate text right now.'),
      },
      502,
      cors
    );
  }
}

async function handleMediaUploadCoverEdge(
  request: Request,
  env: UniversalEdgeEnv,
  cors: Record<string, string>
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse(
      { code: 'method_not_allowed', error: 'Use POST /api/media/upload-cover.' },
      405,
      { ...cors, Allow: 'POST' }
    );
  }

  const auth = await verifySupabaseJwtEdge(request.headers.get('authorization'), env, {
    requireServiceRole: true,
  });
  if (!auth.ok) {
    return jsonResponse(
      {
        code: auth.code,
        error: auth.message,
        ...(auth.banReason ? { banReason: auth.banReason } : {}),
      },
      auth.status,
      cors
    );
  }

  const role = auth.profile?.role ?? 'listener';
  if (role !== 'creator' && role !== 'admin' && !auth.profile?.admin) {
    return jsonResponse(
      {
        code: 'forbidden',
        error: 'Creator or Admin privileges are required to upload cover images.',
      },
      403,
      cors
    );
  }

  let body: { dataBase64?: unknown } = {};
  try {
    body = (await request.json()) as { dataBase64?: unknown };
  } catch {
    body = {};
  }

  const decoded = decodeBase64ImagePayload(
    typeof body?.dataBase64 === 'string' ? body.dataBase64 : ''
  );
  if (!decoded.ok) {
    return jsonResponse({ code: 'invalid_image', error: decoded.error }, 400, cors);
  }

  try {
    const uploaded = await uploadCoverToSupabaseStorage({
      supabaseUrl: auth.supabaseUrl,
      serviceRoleKey: auth.serviceRoleKey,
      uid: auth.uid,
      bytes: decoded.bytes,
      mimeType: decoded.mimeType,
      ext: decoded.ext,
    });
    return jsonResponse(
      {
        ok: true,
        url: uploaded.publicUrl,
        objectPath: uploaded.objectPath,
        mimeType: decoded.mimeType,
      },
      200,
      cors
    );
  } catch (err) {
    console.error('[media/upload-cover] Upload error:', err);
    return jsonResponse(
      {
        code: 'upload_failed',
        error: sanitizePublicErrorMessage(err, 'Could not upload cover image.'),
      },
      502,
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

  if (recoveryRoutes.includes(path)) {
    const cfg = await resolveEdgeSupabaseConfig(env);
    if (path === recoveryRoutes[0]) {
      return paymentRecovery(request, env, cfg, null, await resolveEdgeSecret(env.RAZORPAY_WEBHOOK_SECRET), cors);
    }
    const admin = await requireEdgeAdmin(request, env, cors);
    if (!admin.ok) return admin.response;
    return paymentRecovery(request, env, cfg, {uid:admin.uid}, '', cors);
  }
  if (path === '/api/translate') {
    return handleTranslateEdge(request, env, cors);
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
  if (path === '/api/coins/ad-reward') {
    return handleCoinsAdRewardEdge(request, env, cors);
  }
  if (path === '/api/coins/admin-adjust') {
    return handleCoinsAdminAdjustEdge(request, env, cors);
  }
  if (path === '/api/coins/pricing') {
    return handleCoinsPricingEdge(request, env, cors);
  }
  if (path === '/api/coins/purchase') {
    return handleCoinsPurchaseDisabledEdge(cors);
  }
  if (path === '/api/session/register') {
    return handleSessionRegisterEdge(request, env, cors);
  }
  if (path === '/api/session/heartbeat') {
    return handleSessionHeartbeatEdge(request, env, cors);
  }
  if (path === '/api/session/logout') {
    return handleSessionLogoutEdge(request, env, cors);
  }
  if (path === '/api/session/status') {
    return handleSessionStatusEdge(request, url, env, cors);
  }
  if (path === '/api/session/admin') {
    return handleSessionAdminEdge(request, env, cors);
  }
  if (path === '/api/admin/analytics') {
    return handleAdminAnalyticsEdge(request, url, env, cors);
  }
  if (path === '/api/admin/cms') {
    return handleAdminCmsEdge(request, env, cors);
  }
  if (path === '/api/media/authorize') {
    return handleStorageApiRequest('playback-url', request, url, env, cors);
  }
  if (path === '/api/media/upload-cover') {
    return handleMediaUploadCoverEdge(request, env, cors);
  }
  if (path === '/api/media/proxy-token') {
    return handleProxyToken(request, env, cors);
  }
  if (path === '/api/media/proxy') {
    return handleProxyStream(request, url, env, cors);
  }
  if (path.startsWith('/api/storage/')) {
    const action = path.slice('/api/storage/'.length).replace(/\/+$/, '').toLowerCase();
    return handleStorageApiRequest(action, request, url, env, cors);
  }
  if (path === '/api/health') {
    const [razorpayConfigured, supaCfg] = await Promise.all([
      isRazorpayConfigured(env),
      resolveEdgeSupabaseConfig(env),
    ]);
    const storageSummary = getStorageConfigSummary(env);
    return jsonResponse(
      {
        ok: true,
        service: serviceName,
        proxy: true,
        supabaseConfigured: Boolean(supaCfg.url && (supaCfg.serviceRoleKey || supaCfg.anonKey)),
        supabaseAdminConfigured: Boolean(supaCfg.url && supaCfg.serviceRoleKey),
        storageProvider: storageSummary.storageProvider,
        storageConfigured: storageSummary.storageConfigured,
        cdnProvider: storageSummary.cdnProvider,
        cdnConfigured: storageSummary.cdnConfigured,
        cdnSigningConfigured: storageSummary.cdnSigningConfigured,
        deliveryMode: storageSummary.deliveryMode,
        razorpayConfigured,
      },
      200,
      cors
    );
  }

  return jsonResponse({ code: 'not_found', error: `API route "${path}" not found.` }, 404, cors);
}
