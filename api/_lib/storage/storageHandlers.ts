/**
 * Unified, runtime-agnostic Web Fetch API handlers for /api/storage/*.
 * Zero Node.js built-ins — runs identically on Node.js (server.ts), Vercel,
 * Netlify Functions v2, and Cloudflare Workers.
 */

import {
  getDefaultMimeTypeForFormat,
  isValidId,
  isValidUuid,
  mapDailyUnlockRow,
  mapEconomySettingsRow,
  mapEpisodeRow,
  mapProfileRow,
  mapStoryRow,
  mapUnlockRow,
  resolveS3RefForFormat,
  type DbRow,
} from '../dbMappers.js';
import {
  canAccessEpisode,
  resolveEffectiveEpisodePrice,
} from '../episodeAccess.js';
import { validateRangeHeader } from '../mediaProxySecurity.js';
import { PRIVATE_PROXY_CACHE_CONTROL } from './cdnSigner.js';
import {
  extractFileExtension,
  generateVersionedObjectPath,
  inferCategoryFromObjectPath,
  inferMimeFromObjectPath,
  isFreePreviewStoragePath,
  isValidRelativeObjectPath,
  parseStructuredStoragePath,
  resolveAllowedMediaFormat,
  verifyMediaMagicBytes,
  type MediaCategory,
} from './mediaValidation.js';
import {
  buildAdminFolderName,
  buildCreatorFolderName,
  computeNextAssetVersion,
  generateMediaAssetId,
  generateStoryFolderId,
  generateUserCode,
  isValidStoryFolderId,
  isValidUserCode,
} from '../../../src/utils/identityRules.js';
import {
  getStorageConfigSummary,
  resolveCdnConfig,
  resolveStorageConfig,
  type StorageEnv,
} from './storageConfig.js';
import {
  deleteMedia,
  fetchMediaRange,
  formatStorageHttpError,
  generateSignedUrl,
  generateUploadUrl,
  migrateMedia,
  parseContentRangeTotalSize,
  readBoundedPrefixBytes,
  StorageServiceError,
} from './storageService.js';
import {
  confirmStorageObjectAtomic,
  getActiveObjectsForSlotPrefix,
  incrementDailyStorageUsage,
  listExistingVersionsForSlotPrefix,
  listRecentMigrationRuns,
  listSupersededStorageObjects,
  loadMeasuredStorageUsage,
  loadStorageLimitsFromDb,
  recordMigrationRunInDb,
  recordStorageObjectInDb,
  saveStorageLimitsToDb,
  type SupabaseRestTarget,
} from './storageTelemetryDb.js';
import { evaluateStorageUsage } from './usageTracker.js';

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();
const STREAM_TOKEN_TTL_SEC = 5 * 60; // 5 minutes for proxy fallback tokens

// Explicit column projections for playback authorization (avoid wildcard select=*)
const EPISODE_AUTH_COLUMNS =
  'id,story_id,creator_owner_uid,price_stars,media_ref,audio_ref,video_media_ref,is_deleted';
const STORY_AUTH_COLUMNS =
  'id,price_override_coins,is_deleted';
const ECONOMY_AUTH_COLUMNS =
  'id,daily_free_enabled,daily_free_limit';
const UNLOCK_AUTH_COLUMNS =
  'id,user_id,episode_id,story_id';
const DAILY_UNLOCK_AUTH_COLUMNS =
  'id,user_id,episode_id,story_id,unlock_date';
const PROFILE_AUTH_COLUMNS =
  'id,email,display_name,user_code,role,is_disabled,banned,ban_reason,preferred_language,preferred_format';
const SESSION_AUTH_COLUMNS =
  'user_id,session_id,device_info,updated_at';

function jsonResp(body: unknown, status: number, cors: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...cors,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function readEnvStr(env: StorageEnv, key: string): string {
  const val = env[key];
  if (typeof val === 'string') return val.trim();
  return '';
}

function resolveSupabaseRest(env: StorageEnv): SupabaseRestTarget | null {
  const url = readEnvStr(env, 'SUPABASE_URL') || readEnvStr(env, 'VITE_SUPABASE_URL');
  const serviceRoleKey = readEnvStr(env, 'SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !serviceRoleKey) return null;
  return { url, serviceRoleKey };
}

async function resolveSigningSecretBytes(env: StorageEnv): Promise<Uint8Array | null> {
  const explicit =
    readEnvStr(env, 'MEDIA_SIGNING_SECRET') ||
    readEnvStr(env, 'CDN_SIGNING_SECRET') ||
    readEnvStr(env, 'SUPABASE_SERVICE_ROLE_KEY') ||
    readEnvStr(env, 'STORAGE_SECRET_KEY');
  if (explicit.length < 16) return null;
  const digest = await crypto.subtle.digest(
    'SHA-256',
    TEXT_ENCODER.encode(`dhruv-tales-s3-stream-v1:${explicit}`)
  );
  return new Uint8Array(digest);
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(input: string): Uint8Array {
  const norm = input.replace(/-/g, '+').replace(/_/g, '/');
  const pad = (4 - (norm.length % 4)) % 4;
  const bin = atob(norm + '='.repeat(pad));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

interface StreamTokenPayload {
  episodeId: string;
  objectPath: string;
  uid: string;
  format: 'audio' | 'video';
  exp: number;
}

interface UploadAllocationTokenPayload {
  objectPath: string;
  storyId: string;
  episodeId: string | null;
  slotPrefix: string;
  version: number;
  assetId: string;
  issuedAtMs: number;
}

const ALLOCATION_TOKEN_TTL_SEC = 60 * 60; // 60 minutes (covers upload + verification retries)

async function mintUploadAllocationToken(
  payload: UploadAllocationTokenPayload,
  env: StorageEnv
): Promise<string | null> {
  const secretBytes = await resolveSigningSecretBytes(env);
  if (!secretBytes) return null;
  const fullPayload = { ...payload, exp: payload.issuedAtMs + ALLOCATION_TOKEN_TTL_SEC * 1000 };
  const encodedPayload = bytesToBase64Url(TEXT_ENCODER.encode(JSON.stringify(fullPayload)));
  const key = await crypto.subtle.importKey(
    'raw',
    secretBytes.buffer.slice(secretBytes.byteOffset, secretBytes.byteOffset + secretBytes.byteLength) as ArrayBuffer,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, TEXT_ENCODER.encode(`alloc:${encodedPayload}`))
  );
  return `${encodedPayload}.${bytesToBase64Url(sig)}`;
}

async function verifyUploadAllocationToken(
  token: string,
  env: StorageEnv
): Promise<(UploadAllocationTokenPayload & { exp: number }) | null> {
  const secretBytes = await resolveSigningSecretBytes(env);
  if (!secretBytes) return null;
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  try {
    const provided = base64UrlToBytes(parts[1]);
    const key = await crypto.subtle.importKey(
      'raw',
      secretBytes.buffer.slice(secretBytes.byteOffset, secretBytes.byteOffset + secretBytes.byteLength) as ArrayBuffer,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify']
    );
    const ok = await crypto.subtle.verify(
      'HMAC',
      key,
      provided.buffer.slice(provided.byteOffset, provided.byteOffset + provided.byteLength) as ArrayBuffer,
      TEXT_ENCODER.encode(`alloc:${parts[0]}`)
    );
    if (!ok) return null;
    const decoded = JSON.parse(TEXT_DECODER.decode(base64UrlToBytes(parts[0]))) as Partial<
      UploadAllocationTokenPayload & { exp: number }
    >;
    if (
      typeof decoded.objectPath !== 'string' ||
      typeof decoded.storyId !== 'string' ||
      typeof decoded.slotPrefix !== 'string' ||
      typeof decoded.version !== 'number' ||
      typeof decoded.assetId !== 'string' ||
      typeof decoded.issuedAtMs !== 'number' ||
      typeof decoded.exp !== 'number' ||
      decoded.exp < Date.now()
    ) {
      return null;
    }
    return decoded as UploadAllocationTokenPayload & { exp: number };
  } catch {
    return null;
  }
}

async function mintProxyStreamToken(
  payload: Omit<StreamTokenPayload, 'exp'>,
  env: StorageEnv,
  ttlSec = STREAM_TOKEN_TTL_SEC
): Promise<{ token: string; expiresAt: number } | null> {
  const secretBytes = await resolveSigningSecretBytes(env);
  if (!secretBytes) return null;
  const expiresAt = Date.now() + ttlSec * 1000;
  const fullPayload: StreamTokenPayload = { ...payload, exp: expiresAt };
  const encodedPayload = bytesToBase64Url(TEXT_ENCODER.encode(JSON.stringify(fullPayload)));
  const key = await crypto.subtle.importKey(
    'raw',
    secretBytes.buffer.slice(secretBytes.byteOffset, secretBytes.byteOffset + secretBytes.byteLength) as ArrayBuffer,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, TEXT_ENCODER.encode(encodedPayload))
  );
  return { token: `${encodedPayload}.${bytesToBase64Url(sig)}`, expiresAt };
}

async function verifyProxyStreamToken(
  token: string,
  env: StorageEnv
): Promise<StreamTokenPayload | null> {
  const secretBytes = await resolveSigningSecretBytes(env);
  if (!secretBytes) return null;
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  try {
    const provided = base64UrlToBytes(parts[1]);
    const key = await crypto.subtle.importKey(
      'raw',
      secretBytes.buffer.slice(secretBytes.byteOffset, secretBytes.byteOffset + secretBytes.byteLength) as ArrayBuffer,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const expected = new Uint8Array(
      await crypto.subtle.sign('HMAC', key, TEXT_ENCODER.encode(parts[0]))
    );
    if (provided.length !== expected.length) return null;
    let diff = 0;
    for (let i = 0; i < expected.length; i++) diff |= provided[i] ^ expected[i];
    if (diff !== 0) return null;

    const parsed = JSON.parse(TEXT_DECODER.decode(base64UrlToBytes(parts[0]))) as StreamTokenPayload;
    if (!parsed || !isValidRelativeObjectPath(parsed.objectPath) || !parsed.exp || parsed.exp <= Date.now()) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

interface VerifiedAuthUser {
  uid: string;
  email: string;
  role: 'listener' | 'creator' | 'admin';
  isAdmin: boolean;
  isCreator: boolean;
  profile: ReturnType<typeof mapProfileRow>;
}

async function supaGetJson<T>(
  supa: SupabaseRestTarget,
  path: string
): Promise<T | null> {
  const res = await fetch(`${supa.url.replace(/\/+$/, '')}/rest/v1/${path}`, {
    headers: {
      apikey: supa.serviceRoleKey,
      Authorization: `Bearer ${supa.serviceRoleKey}`,
    },
  });
  if (!res.ok) return null;
  return (await res.json()) as T;
}

async function verifyBearerUser(
  request: Request,
  supa: SupabaseRestTarget
): Promise<{ user: VerifiedAuthUser | null; error?: { status: number; code: string; message: string } }> {
  const authHeader = request.headers.get('authorization') || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  const token = match?.[1]?.trim();
  if (!token) {
    return { user: null };
  }

  const userRes = await fetch(`${supa.url.replace(/\/+$/, '')}/auth/v1/user`, {
    headers: {
      apikey: supa.serviceRoleKey,
      Authorization: `Bearer ${token}`,
    },
  });
  if (!userRes.ok) {
    return {
      user: null,
      error: { status: 401, code: 'invalid_auth_token', message: 'Invalid or expired sign-in session.' },
    };
  }
  const authUser = (await userRes.json()) as { id?: string; email?: string };
  if (!authUser?.id || !isValidUuid(authUser.id)) {
    return {
      user: null,
      error: { status: 401, code: 'invalid_auth_token', message: 'Invalid user identity.' },
    };
  }

  const [profiles, sessions] = await Promise.all([
    supaGetJson<DbRow[]>(
      supa,
      `profiles?id=eq.${encodeURIComponent(authUser.id)}&select=${PROFILE_AUTH_COLUMNS}`
    ),
    supaGetJson<DbRow[]>(
      supa,
      `sessions?user_id=eq.${encodeURIComponent(authUser.id)}&select=${SESSION_AUTH_COLUMNS}`
    ),
  ]);

  const profileRow = profiles?.[0];
  if (!profileRow) {
    return {
      user: null,
      error: { status: 403, code: 'profile_not_found', message: 'User profile not found.' },
    };
  }
  const profile = mapProfileRow(profileRow, sessions?.[0] ?? null);
  if (profile.banned || profile.isDisabled) {
    return {
      user: null,
      error: { status: 403, code: 'account_banned', message: 'Your account has been suspended.' },
    };
  }

  const role =
    profile.role === 'admin' ? 'admin' : profile.role === 'creator' ? 'creator' : 'listener';
  return {
    user: {
      uid: authUser.id,
      email: profile.email || authUser.email || '',
      role,
      isAdmin: role === 'admin',
      isCreator: role === 'creator' || role === 'admin',
      profile,
    },
  };
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  try {
    const parsed = (await request.json()) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

async function supaPatchJson(
  supa: SupabaseRestTarget,
  path: string,
  body: Record<string, unknown>
): Promise<boolean> {
  try {
    const res = await fetch(`${supa.url.replace(/\/+$/, '')}/rest/v1/${path}`, {
      method: 'PATCH',
      headers: {
        apikey: supa.serviceRoleKey,
        Authorization: `Bearer ${supa.serviceRoleKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function resolveOrAssignProfileUserCode(
  supa: SupabaseRestTarget,
  uid: string,
  existingCode?: string
): Promise<string> {
  if (existingCode && isValidUserCode(existingCode)) return existingCode.trim();
  const rows = await supaGetJson<Array<{ user_code?: string | null }>>(
    supa,
    `profiles?id=eq.${encodeURIComponent(uid)}&select=user_code`
  );
  const found = rows?.[0]?.user_code;
  if (found && isValidUserCode(found)) return found.trim();
  const generated = generateUserCode();
  await supaPatchJson(supa, `profiles?id=eq.${encodeURIComponent(uid)}`, { user_code: generated });
  return generated;
}

async function verifyStoryOwnership(
  supa: SupabaseRestTarget,
  storyId: string,
  user: VerifiedAuthUser
): Promise<{ allowed: boolean; exists: boolean; story?: DbRow }> {
  const rows = await supaGetJson<DbRow[]>(
    supa,
    `stories?id=eq.${encodeURIComponent(storyId)}&select=id,title,slug,folder_id,creator_id,creator_name,creator_owner_uid`
  );
  const story = rows?.[0];
  if (!story) {
    return { allowed: false, exists: false };
  }
  if (user.isAdmin) {
    return { allowed: true, exists: true, story };
  }
  if (!user.isCreator) {
    return { allowed: false, exists: true, story };
  }
  return {
    allowed: story.creator_owner_uid === user.uid,
    exists: true,
    story,
  };
}

/**
 * Dispatcher for all /api/storage/* endpoints.
 */
export async function handleStorageApiRequest(
  action: string,
  request: Request,
  url: URL,
  env: StorageEnv,
  cors: Record<string, string>
): Promise<Response> {
  const supa = resolveSupabaseRest(env);
  const storageConfig = resolveStorageConfig(env);
  const cdnConfig = resolveCdnConfig(env);

  try {
    // 1. POST /api/storage/upload-url (Admin & authorized owning Creator ONLY)
    if (action === 'upload-url') {
      if (request.method !== 'POST') {
        return jsonResp({ code: 'method_not_allowed', error: 'Use POST /api/storage/upload-url.' }, 405, cors);
      }
      if (!supa) {
        return jsonResp({ code: 'server_not_configured', error: 'Supabase server credentials are not configured.' }, 503, cors);
      }
      if (!storageConfig.configured) {
        return jsonResp(
          {
            code: 'storage_not_configured',
            error:
              'Backblaze B2 / S3 storage is not configured on the server yet. Set STORAGE_ENDPOINT, STORAGE_BUCKET, STORAGE_ACCESS_KEY, and STORAGE_SECRET_KEY.',
          },
          503,
          cors
        );
      }

      const authRes = await verifyBearerUser(request, supa);
      if (authRes.error) return jsonResp({ code: authRes.error.code, error: authRes.error.message }, authRes.error.status, cors);
      if (!authRes.user) return jsonResp({ code: 'unauthenticated', error: 'Sign in required.' }, 401, cors);
      if (!authRes.user.isCreator) {
        return jsonResp({ code: 'forbidden', error: 'Only Admin and authorized Creators can upload media.' }, 403, cors);
      }

      const body = await readJsonBody(request);
      const storyId = typeof body.storyId === 'string' && isValidId(body.storyId.trim()) ? body.storyId.trim() : '';
      const episodeId =
        typeof body.episodeId === 'string' && isValidId(body.episodeId.trim()) ? body.episodeId.trim() : undefined;
      const requestedEpNum =
        typeof body.episodeNumber === 'number' && Number.isFinite(body.episodeNumber) && body.episodeNumber >= 1
          ? Math.min(10000, Math.floor(body.episodeNumber))
          : undefined;
      const fileName = typeof body.fileName === 'string' ? body.fileName.trim() : '';
      const mimeType = typeof body.contentType === 'string' ? body.contentType.trim() : '';
      const fileSizeBytes = typeof body.sizeBytes === 'number' ? body.sizeBytes : 0;
      const purpose =
        body.purpose === 'trailer' || body.purpose === 'demo' || body.purpose === 'cover'
          ? body.purpose
          : 'episode';
      const expectedCategory: MediaCategory | undefined =
        body.category === 'audio' || body.category === 'video' || body.category === 'thumbnail'
          ? body.category
          : undefined;

      if (!storyId || !fileName) {
        return jsonResp({ code: 'invalid_request', error: 'storyId and fileName are required.' }, 400, cors);
      }

      const ownership = await verifyStoryOwnership(supa, storyId, authRes.user);
      if (!ownership.exists || !ownership.story) {
        return jsonResp({ code: 'story_not_found', error: 'Target story not found.' }, 404, cors);
      }
      if (!ownership.allowed) {
        return jsonResp({ code: 'forbidden', error: 'You can only upload media to your own stories.' }, 403, cors);
      }

      const allowed = resolveAllowedMediaFormat({ fileName, mimeType, expectedCategory });
      if (!allowed) {
        return jsonResp(
          {
            code: 'unsupported_media_type',
            error: 'Supported formats: MP3, AAC, M4A (audio), MP4, WebM (video), WebP/JPG/PNG (thumbnails).',
          },
          400,
          cors
        );
      }

      if (!Number.isFinite(fileSizeBytes) || fileSizeBytes <= 0 || fileSizeBytes > allowed.maxBytes) {
        return jsonResp(
          {
            code: 'invalid_file_size',
            error: `File size must be between 1 byte and ${Math.round(allowed.maxBytes / (1024 * 1024))} MB.`,
          },
          400,
          cors
        );
      }

      // Enforce configurable free-plan hard limits before issuing upload URL
      const [limits, usageTotals] = await Promise.all([
        loadStorageLimitsFromDb(supa, env),
        loadMeasuredStorageUsage(supa),
      ]);
      const usageSummary = evaluateStorageUsage(usageTotals, limits);
      if (usageSummary.hardLimitBlocked.uploadsBlocked) {
        return jsonResp(
          {
            code: 'storage_limit_reached',
            error: usageSummary.hardLimitBlocked.reasons.join(' '),
          },
          429,
          cors
        );
      }

      // Resolve immutable creator folder: <creatorSlug>_<11digitUserId> or admin_<11digitUserId>
      const storyRow = ownership.story;
      let creatorFolder = '';
      const linkedCreatorId = typeof storyRow.creator_id === 'string' ? storyRow.creator_id.trim() : '';
      if (linkedCreatorId) {
        const creators = await supaGetJson<Array<{ id?: string; name?: string; folder_slug?: string | null; owner_uid?: string | null }>>(
          supa,
          `creators?id=eq.${encodeURIComponent(linkedCreatorId)}&select=id,name,folder_slug,owner_uid`
        );
        const creator = creators?.[0];
        if (creator) {
          if (typeof creator.folder_slug === 'string' && /^[a-z0-9-]+_[0-9]{11}$/.test(creator.folder_slug.trim())) {
            creatorFolder = creator.folder_slug.trim();
          } else {
            const ownerUid = typeof creator.owner_uid === 'string' && creator.owner_uid ? creator.owner_uid : authRes.user.uid;
            const ownerCode = await resolveOrAssignProfileUserCode(
              supa,
              ownerUid,
              ownerUid === authRes.user.uid ? authRes.user.profile.userCode : undefined
            );
            creatorFolder = buildCreatorFolderName(String(creator.name ?? storyRow.creator_name ?? 'creator'), ownerCode);
            await supaPatchJson(supa, `creators?id=eq.${encodeURIComponent(linkedCreatorId)}`, {
              folder_slug: creatorFolder,
            });
          }
        }
      }
      if (!creatorFolder) {
        const uploaderCode = await resolveOrAssignProfileUserCode(
          supa,
          authRes.user.uid,
          authRes.user.profile.userCode
        );
        creatorFolder = buildAdminFolderName(uploaderCode);
      }

      // Resolve immutable unique story folder ID
      let storyFolderId =
        typeof storyRow.folder_id === 'string' && isValidStoryFolderId(storyRow.folder_id)
          ? storyRow.folder_id.trim().toLowerCase()
          : '';
      if (!storyFolderId) {
        storyFolderId = generateStoryFolderId();
        await supaPatchJson(supa, `stories?id=eq.${encodeURIComponent(storyId)}`, {
          folder_id: storyFolderId,
        });
      }

      // Resolve episode number for episode/demo assets
      let episodeNumber = requestedEpNum;
      if (!episodeNumber && episodeId && purpose !== 'trailer' && purpose !== 'cover') {
        const epRows = await supaGetJson<Array<{ episode_number?: number }>>(
          supa,
          `episodes?id=eq.${encodeURIComponent(episodeId)}&select=episode_number`
        );
        const epNumFromDb = epRows?.[0]?.episode_number;
        if (typeof epNumFromDb === 'number' && epNumFromDb >= 1) {
          episodeNumber = Math.floor(epNumFromDb);
        }
      }
      if (!episodeNumber && purpose !== 'trailer' && purpose !== 'cover') {
        // Fallback: next slot number for new episode uploads before episode row is saved
        const countRows = await supaGetJson<Array<{ episode_number?: number }>>(
          supa,
          `episodes?story_id=eq.${encodeURIComponent(storyId)}&is_deleted=eq.false&order=episode_number.desc&limit=1&select=episode_number`
        );
        episodeNumber = (Number(countRows?.[0]?.episode_number ?? 0) || 0) + 1;
      }

      const storyTitleOrSlug =
        (typeof storyRow.title === 'string' && storyRow.title.trim()) ||
        (typeof storyRow.slug === 'string' && storyRow.slug.trim()) ||
        storyId;

      // Determine exact next version number (v1, v2, v3...) inside the target folder.
      // CRITICAL: Never treat a failed version lookup as empty/v1 — fail safely so
      // existing working media is never overwritten or collided with.
      const sampleV1Path = generateVersionedObjectPath({
        creatorFolder,
        storyTitleOrSlug,
        storyFolderId,
        category: allowed.category,
        purpose,
        episodeNumber,
        version: 1,
        ext: allowed.ext,
      });
      const slotPrefix = sampleV1Path.slice(0, sampleV1Path.lastIndexOf('/') + 1);
      const versionLookup = await listExistingVersionsForSlotPrefix(supa, slotPrefix);
      if (!versionLookup.ok) {
        return jsonResp(
          {
            code: 'version_lookup_failed',
            retryable: true,
            error:
              'Unable to verify existing media versions right now. Please retry the upload in a moment. Your current media has not been changed.',
          },
          503,
          cors
        );
      }
      const nextVersion = computeNextAssetVersion(versionLookup.versions);
      // Allocate a collision-resistant CSPRNG asset ID so even 50+ simultaneous uploads
      // or multi-tab replacements receive strictly unique, immutable object paths.
      const assetId = generateMediaAssetId();
      const issuedAtMs = Date.now();

      const objectPath = generateVersionedObjectPath({
        creatorFolder,
        storyTitleOrSlug,
        storyFolderId,
        category: allowed.category,
        purpose,
        episodeNumber,
        version: nextVersion,
        assetId,
        ext: allowed.ext,
      });

      const uploadGrant = await generateUploadUrl({
        objectPath,
        contentType: allowed.mimeType,
        expiresInSec: 15 * 60,
        config: storageConfig,
        env,
      });

      const allocationToken = await mintUploadAllocationToken(
        {
          objectPath: uploadGrant.objectPath,
          storyId,
          episodeId: episodeId ?? null,
          slotPrefix,
          version: nextVersion,
          assetId,
          issuedAtMs,
        },
        env
      );

      await incrementDailyStorageUsage(supa, { classCOps: 1 });

      return jsonResp(
        {
          ok: true,
          objectPath: uploadGrant.objectPath,
          uploadUrl: uploadGrant.uploadUrl,
          method: uploadGrant.method,
          headers: uploadGrant.headers,
          contentType: allowed.mimeType,
          category: allowed.category,
          version: nextVersion,
          assetId,
          ...(allocationToken ? { allocationToken } : {}),
          episodeNumber,
          expiresAt: uploadGrant.expiresAt,
        },
        200,
        cors
      );
    }

    // 2. POST /api/storage/confirm-upload (Verifies actual bytes & magic signature!)
    if (action === 'confirm-upload') {
      if (request.method !== 'POST') {
        return jsonResp({ code: 'method_not_allowed', error: 'Use POST /api/storage/confirm-upload.' }, 405, cors);
      }
      if (!supa || !storageConfig.configured) {
        return jsonResp({ code: 'storage_not_configured', error: 'Storage is not configured.' }, 503, cors);
      }

      const authRes = await verifyBearerUser(request, supa);
      if (authRes.error) return jsonResp({ code: authRes.error.code, error: authRes.error.message }, authRes.error.status, cors);
      if (!authRes.user || !authRes.user.isCreator) {
        return jsonResp({ code: 'forbidden', error: 'Creator or Admin access required.' }, 403, cors);
      }

      const body = await readJsonBody(request);
      const objectPath = typeof body.objectPath === 'string' ? body.objectPath.trim() : '';
      const storyId = typeof body.storyId === 'string' && isValidId(body.storyId.trim()) ? body.storyId.trim() : '';
      const episodeId =
        typeof body.episodeId === 'string' && isValidId(body.episodeId.trim()) ? body.episodeId.trim() : null;

      if (!isValidRelativeObjectPath(objectPath) || !storyId) {
        return jsonResp({ code: 'invalid_request', error: 'Valid objectPath and storyId are required.' }, 400, cors);
      }

      const ownership = await verifyStoryOwnership(supa, storyId, authRes.user);
      if (!ownership.allowed) {
        return jsonResp({ code: 'forbidden', error: 'Not authorized to confirm uploads for this story.' }, 403, cors);
      }

      // Single ranged GET via host-only presigned URL (Range attached after signing)
      // retrieves size (Content-Range), ETag, and first 64 magic bytes safely.
      const headerRes = await fetchMediaRange({
        objectPath,
        rangeHeader: 'bytes=0-63',
        method: 'GET',
        cache: 'no-store',
        config: storageConfig,
        env,
      });

      if (headerRes.status === 404 || headerRes.status === 416) {
        return jsonResp({ code: 'upload_missing', error: 'Uploaded file was not found in storage.' }, 404, cors);
      }

      if (!headerRes.ok) {
        const errorXml = await headerRes.text().catch(() => '');
        throw new StorageServiceError(
          formatStorageHttpError('Upload verification request', storageConfig.provider, headerRes.status, errorXml),
          'metadata_failed',
          502
        );
      }

      const contentRangeTotal =
        headerRes.status === 206
          ? parseContentRangeTotalSize(headerRes.headers.get('content-range'))
          : null;
      const contentLengthHeader = Number(headerRes.headers.get('content-length') ?? '0');

      // Always limit body reading to 64 bytes and cancel remaining stream immediately
      // so an HTTP 200 fallback never buffers an entire audio/video file in memory.
      const headerBytes = await readBoundedPrefixBytes(headerRes, 64);

      const totalSizeBytes =
        headerRes.status === 206
          ? contentRangeTotal ?? 0
          : Number.isFinite(contentLengthHeader) && contentLengthHeader > 0
            ? contentLengthHeader
            : headerBytes.byteLength;
      const etagRaw = headerRes.headers.get('etag');
      const etag = etagRaw ? etagRaw.replace(/^"|"$/g, '') : null;

      if (headerRes.status === 206 && contentRangeTotal === null) {
        await deleteMedia({ objectPath, config: storageConfig, env }).catch(() => undefined);
        throw new StorageServiceError(
          'Upload verification received HTTP 206 without a valid Content-Range header. Failed upload was cleaned up.',
          'metadata_failed',
          502
        );
      }

      if (totalSizeBytes <= 0 || headerBytes.byteLength <= 0) {
        await deleteMedia({ objectPath, config: storageConfig, env }).catch(() => undefined);
        return jsonResp({ code: 'upload_missing', error: 'Uploaded file is empty or corrupt and was removed from storage.' }, 400, cors);
      }

      const ext = extractFileExtension(objectPath);
      const magic = verifyMediaMagicBytes(headerBytes, ext);

      if (!magic.valid) {
        // Immediately delete invalid/spoofed upload from Backblaze B2 (zero storage waste)
        await deleteMedia({ objectPath, config: storageConfig, env }).catch(() => undefined);
        return jsonResp(
          {
            code: 'invalid_media_content',
            error: `Uploaded file content did not match .${ext.toUpperCase()} format (detected: ${magic.detected}) and was removed.`,
          },
          400,
          cors
        );
      }

      const category = inferCategoryFromObjectPath(objectPath);
      const mimeType = inferMimeFromObjectPath(objectPath);
      const parsedPath = parseStructuredStoragePath(objectPath);
      const slotPrefix = objectPath.slice(0, objectPath.lastIndexOf('/') + 1);
      const version = parsedPath?.version ?? 1;

      const rawAllocationToken =
        typeof body.allocationToken === 'string' ? body.allocationToken.trim() : '';
      let issuedAtMs = Date.now();
      if (rawAllocationToken) {
        const verifiedAlloc = await verifyUploadAllocationToken(rawAllocationToken, env);
        if (
          !verifiedAlloc ||
          verifiedAlloc.objectPath !== objectPath ||
          verifiedAlloc.storyId !== storyId ||
          verifiedAlloc.slotPrefix !== slotPrefix ||
          verifiedAlloc.version !== version
        ) {
          return jsonResp(
            {
              code: 'invalid_allocation_token',
              error: 'Upload allocation token is invalid or does not match this media object.',
            },
            400,
            cors
          );
        }
        issuedAtMs = verifiedAlloc.issuedAtMs;
      }

      // 1. Fail safely if currently active version metadata cannot be verified.
      //    Never interpret a lookup failure as absence of active media.
      const activeLookup = await getActiveObjectsForSlotPrefix(supa, slotPrefix);
      if (!activeLookup.ok) {
        return jsonResp(
          {
            ok: false,
            code: 'active_version_lookup_failed',
            retryable: true,
            error:
              'Unable to verify currently active media right now. Your uploaded file was preserved; please retry confirmation without re-uploading.',
          },
          503,
          cors
        );
      }

      const issuedAtIso = new Date(issuedAtMs).toISOString();
      const syncMediaRef = body.syncMediaRef === true;

      // 2. Execute atomic, slot-serialized PostgreSQL RPC transaction.
      //    Handles idempotency (already_active / stale_superseded), advisory
      //    locking across concurrent confirmations (including first upload),
      //    recheck of active versions under lock, insert + supersede in a single
      //    transaction, optional atomic episode media_ref sync, and full rollback
      //    on any error. Never deletes Backblaze B2 objects on failure.
      const commitRes = await confirmStorageObjectAtomic(supa, {
        objectPath,
        storyId,
        episodeId,
        ownerUid: authRes.user.uid,
        provider: storageConfig.provider,
        category,
        mimeType,
        sizeBytes: totalSizeBytes,
        etag,
        version,
        slotPrefix,
        issuedAtIso,
        syncMediaRef,
      });

      if (!commitRes.ok) {
        if (commitRes.code === 'conflict') {
          return jsonResp(
            {
              ok: false,
              code: 'confirmation_conflict',
              retryable: false,
              error: commitRes.error,
            },
            409,
            cors
          );
        }
        if (commitRes.code === 'invalid_request') {
          return jsonResp(
            {
              ok: false,
              code: 'invalid_request',
              retryable: false,
              error: commitRes.error,
            },
            400,
            cors
          );
        }
        if (commitRes.code === 'not_found') {
          return jsonResp(
            {
              ok: false,
              code: 'not_found',
              retryable: false,
              error: commitRes.error,
            },
            404,
            cors
          );
        }
        if (commitRes.code === 'migration_missing') {
          return jsonResp(
            {
              ok: false,
              code: 'confirmation_rpc_missing',
              retryable: true,
              error:
                'Media confirmation database function is unavailable. Your uploaded file was preserved; please retry after database setup completes.',
            },
            503,
            cors
          );
        }
        return jsonResp(
          {
            ok: false,
            code: 'confirmation_commit_failed',
            retryable: true,
            error:
              'Unable to commit verified media metadata right now. Your uploaded file was preserved; please retry confirmation without re-uploading.',
          },
          503,
          cors
        );
      }

      // 3. Optional usage telemetry runs strictly AFTER the transaction commits.
      //    Skipped on idempotent retries to avoid double-counting; any telemetry
      //    error is isolated and never alters the committed active media state.
      if (!commitRes.idempotent) {
        try {
          await incrementDailyStorageUsage(supa, {
            classBOps: 1, // Single ranged GET for size + 64-byte magic check
            originBytes: headerBytes.byteLength,
          });
        } catch {
          // Non-fatal telemetry isolation
        }
      }

      if (commitRes.outcome === 'stale_superseded') {
        return jsonResp(
          {
            ok: false,
            code: 'stale_upload_superseded',
            superseded: true,
            idempotent: commitRes.idempotent,
            activeObjectPath: commitRes.activeObjectPath,
            objectPath,
            error:
              'A newer upload is already active for this media slot. Your older upload was preserved without replacing the current asset.',
          },
          409,
          cors
        );
      }

      return jsonResp(
        {
          ok: true,
          idempotent: commitRes.idempotent,
          mediaRef: {
            provider: 's3',
            id: objectPath,
            type: category === 'video' ? 'video' : 'audio',
          },
          objectPath,
          sizeBytes: totalSizeBytes,
          mimeType,
          etag,
          version: commitRes.version,
          mediaRefSynced: commitRes.mediaRefSynced,
          ...(parsedPath?.assetId ? { assetId: parsedPath.assetId } : {}),
          detectedFormat: magic.detected,
        },
        200,
        cors
      );
    }

    // 3. POST /api/storage/delete (Admin or owning Creator ONLY)
    if (action === 'delete') {
      if (request.method !== 'POST') {
        return jsonResp({ code: 'method_not_allowed', error: 'Use POST /api/storage/delete.' }, 405, cors);
      }
      if (!supa || !storageConfig.configured) {
        return jsonResp({ code: 'storage_not_configured', error: 'Storage is not configured.' }, 503, cors);
      }

      const authRes = await verifyBearerUser(request, supa);
      if (authRes.error) return jsonResp({ code: authRes.error.code, error: authRes.error.message }, authRes.error.status, cors);
      if (!authRes.user || !authRes.user.isCreator) {
        return jsonResp({ code: 'forbidden', error: 'Creator or Admin access required.' }, 403, cors);
      }

      const body = await readJsonBody(request);
      const objectPath = typeof body.objectPath === 'string' ? body.objectPath.trim() : '';
      if (!isValidRelativeObjectPath(objectPath)) {
        return jsonResp({ code: 'invalid_object_path', error: 'Valid relative objectPath required.' }, 400, cors);
      }

      if (!authRes.user.isAdmin) {
        const rows = await supaGetJson<Array<{ owner_uid?: string }>>(
          supa,
          `storage_objects?object_path=eq.${encodeURIComponent(objectPath)}&select=owner_uid`
        );
        if (!rows?.[0] || rows[0].owner_uid !== authRes.user.uid) {
          return jsonResp({ code: 'forbidden', error: 'You can only delete your own uploaded media.' }, 403, cors);
        }
      }

      await deleteMedia({ objectPath, config: storageConfig, env });
      await recordStorageObjectInDb(supa, {
        objectPath,
        storyId: 'deleted',
        ownerUid: authRes.user.uid,
        provider: storageConfig.provider,
        category: inferCategoryFromObjectPath(objectPath),
        mimeType: inferMimeFromObjectPath(objectPath),
        sizeBytes: 0,
        status: 'deleted',
      });

      return jsonResp({ ok: true, deleted: true, objectPath }, 200, cors);
    }

    // 4. POST /api/storage/playback-url (Enforces auth, ban, Star unlock, free-plan limits)
    if (action === 'playback-url') {
      if (request.method !== 'POST') {
        return jsonResp({ code: 'method_not_allowed', error: 'Use POST /api/storage/playback-url.' }, 405, cors);
      }
      if (!supa) {
        return jsonResp({ code: 'server_not_configured', error: 'Supabase server credentials are not configured.' }, 503, cors);
      }
      if (!storageConfig.configured && !cdnConfig.signingConfigured) {
        return jsonResp(
          {
            code: 'storage_not_configured',
            error: 'Backblaze B2 / Gcore CDN storage is not configured on this server yet.',
          },
          503,
          cors
        );
      }

      const body = await readJsonBody(request);
      const episodeId =
        typeof body.episodeId === 'string' && isValidId(body.episodeId.trim()) ? body.episodeId.trim() : null;
      const requestedFormat: 'audio' | 'video' | null =
        body.format === 'audio' || body.format === 'video' ? body.format : null;
      const requestedPath =
        typeof body.objectPath === 'string' && isValidRelativeObjectPath(body.objectPath.trim())
          ? body.objectPath.trim()
          : null;

      const authRes = await verifyBearerUser(request, supa);
      if (authRes.error) return jsonResp({ code: authRes.error.code, error: authRes.error.message }, authRes.error.status, cors);

      // Free trailer/demo/cover path (strictly cover/, <storyFolderId>_trailer/, or ep-X/demo/)
      if (!episodeId && requestedPath) {
        if (!isFreePreviewStoragePath(requestedPath)) {
          return jsonResp({ code: 'forbidden', error: 'Episode ID is required to authorize full episodes.' }, 403, cors);
        }
        const resolvedFormat = inferCategoryFromObjectPath(requestedPath) === 'video' ? 'video' : 'audio';
        if (cdnConfig.signingConfigured) {
          const signed = await generateSignedUrl({ objectPath: requestedPath, config: storageConfig, cdnConfig, env });
          await incrementDailyStorageUsage(supa, { cdnRequests: 1 });
          return jsonResp(
            {
              ok: true,
              url: signed.url,
              expiresAt: signed.expiresAt,
              delivery: 'cdn_signed',
              format: resolvedFormat,
              mimeType: inferMimeFromObjectPath(requestedPath),
            },
            200,
            cors
          );
        }
        const proxyTok = await mintProxyStreamToken(
          { episodeId: 'preview', objectPath: requestedPath, uid: authRes.user?.uid ?? 'guest', format: resolvedFormat },
          env
        );
        if (!proxyTok) {
          return jsonResp({ code: 'server_not_configured', error: 'MEDIA_SIGNING_SECRET is required.' }, 503, cors);
        }
        return jsonResp(
          {
            ok: true,
            url: `/api/storage/stream?token=${encodeURIComponent(proxyTok.token)}`,
            expiresAt: proxyTok.expiresAt,
            delivery: 'authenticated_proxy_stream',
            format: resolvedFormat,
            mimeType: inferMimeFromObjectPath(requestedPath),
          },
          200,
          cors
        );
      }

      if (!episodeId || !requestedFormat) {
        return jsonResp(
          { code: 'invalid_request', error: 'episodeId and format ("audio" or "video") are required.' },
          400,
          cors
        );
      }

      const [epRows, econRows] = await Promise.all([
        supaGetJson<DbRow[]>(
          supa,
          `episodes?id=eq.${encodeURIComponent(episodeId)}&select=${EPISODE_AUTH_COLUMNS}`
        ),
        supaGetJson<DbRow[]>(
          supa,
          `economy_settings?id=eq.economy&select=${ECONOMY_AUTH_COLUMNS}`
        ),
      ]);
      const epRow = epRows?.[0];
      if (!epRow || epRow.is_deleted === true) {
        return jsonResp({ code: 'episode_not_found', error: 'Episode not found.' }, 404, cors);
      }

      const episode = mapEpisodeRow(epRow);
      const economySettings = mapEconomySettingsRow(econRows?.[0] ?? null);
      const storyRows = episode.storyId
        ? await supaGetJson<DbRow[]>(
            supa,
            `stories?id=eq.${encodeURIComponent(episode.storyId)}&select=${STORY_AUTH_COLUMNS}`
          )
        : null;
      const storyRow = storyRows?.[0];
      if (storyRow && storyRow.is_deleted === true) {
        return jsonResp({ code: 'episode_not_found', error: 'Story has been archived.' }, 404, cors);
      }
      const story = storyRow ? mapStoryRow(storyRow) : null;

      const { ref: s3Ref, resolvedFormat } = resolveS3RefForFormat(episode, requestedFormat);
      if (!s3Ref || !isValidRelativeObjectPath(s3Ref.id)) {
        return jsonResp(
          { code: 'file_not_found', error: `No ${requestedFormat} object path is attached to this episode.` },
          404,
          cors
        );
      }

      const effectivePrice = resolveEffectiveEpisodePrice(episode, story);
      const userProfile = authRes.user?.profile ?? null;
      const isPrivilegedBypass = Boolean(
        userProfile &&
          !userProfile.isDisabled &&
          !userProfile.banned &&
          (userProfile.role === 'admin' || userProfile.uid === episode.creatorOwnerUid)
      );

      let episodeUnlocks: ReturnType<typeof mapUnlockRow>[] = [];
      let dailyUnlocks: ReturnType<typeof mapDailyUnlockRow>[] = [];

      // Skip redundant entitlement lookups when episode is free or caller is active admin/owner
      if (effectivePrice > 0 && !isPrivilegedBypass) {
        if (!authRes.user) {
          return jsonResp(
            {
              code: 'unauthenticated',
              priceCoins: effectivePrice,
              error: 'Sign in and unlock this episode with stars to play it.',
            },
            401,
            cors
          );
        }
        const [unlockRows, dailyRows] = await Promise.all([
          supaGetJson<DbRow[]>(
            supa,
            `unlocks?user_id=eq.${encodeURIComponent(authRes.user.uid)}&episode_id=eq.${encodeURIComponent(episode.id)}&select=${UNLOCK_AUTH_COLUMNS}`
          ),
          supaGetJson<DbRow[]>(
            supa,
            `daily_unlocks?user_id=eq.${encodeURIComponent(authRes.user.uid)}&select=${DAILY_UNLOCK_AUTH_COLUMNS}`
          ),
        ]);
        episodeUnlocks = (unlockRows ?? []).map(mapUnlockRow);
        dailyUnlocks = (dailyRows ?? []).map(mapDailyUnlockRow);
      }

      const access = canAccessEpisode(authRes.user?.profile ?? null, episode, {
        story,
        episodeUnlocks,
        dailyUnlocks,
        economySettings,
      });
      if (!access.allowed) {
        return jsonResp(
          {
            code: 'no_access',
            reason: access.reason,
            priceCoins: access.effectivePriceCoins,
            error: `Unlock this episode for ${access.effectivePriceCoins} stars to watch or listen.`,
          },
          authRes.user ? 403 : 401,
          cors
        );
      }

      // Option A: Expiring Gcore CDN Secure Token URL (keeps origin private, zero cache fragmentation)
      if (cdnConfig.signingConfigured) {
        const signed = await generateSignedUrl({
          objectPath: s3Ref.id,
          config: storageConfig,
          cdnConfig,
          env,
        });
        await incrementDailyStorageUsage(supa, { cdnRequests: 1 });
        return jsonResp(
          {
            ok: true,
            url: signed.url,
            expiresAt: signed.expiresAt,
            delivery: 'cdn_signed',
            format: resolvedFormat,
            mimeType: getDefaultMimeTypeForFormat(resolvedFormat),
          },
          200,
          cors
        );
      }

      // Option B: Secure authenticated proxy stream fallback (when Gcore Secure Token isn't enabled on free plan)
      const [limits, usageTotals] = await Promise.all([
        loadStorageLimitsFromDb(supa, env),
        loadMeasuredStorageUsage(supa),
      ]);
      const usageSummary = evaluateStorageUsage(usageTotals, limits);
      if (usageSummary.hardLimitBlocked.originEgressBlocked) {
        return jsonResp(
          {
            code: 'bandwidth_limit_reached',
            error: usageSummary.hardLimitBlocked.reasons.join(' '),
          },
          429,
          cors
        );
      }

      const proxyTok = await mintProxyStreamToken(
        {
          episodeId: episode.id,
          objectPath: s3Ref.id,
          uid: authRes.user?.uid ?? 'guest',
          format: resolvedFormat,
        },
        env
      );
      if (!proxyTok) {
        return jsonResp({ code: 'server_not_configured', error: 'MEDIA_SIGNING_SECRET is required.' }, 503, cors);
      }

      return jsonResp(
        {
          ok: true,
          url: `/api/storage/stream?token=${encodeURIComponent(proxyTok.token)}`,
          expiresAt: proxyTok.expiresAt,
          delivery: 'authenticated_proxy_stream',
          format: resolvedFormat,
          mimeType: inferMimeFromObjectPath(s3Ref.id),
        },
        200,
        cors
      );
    }

    // 5. GET/HEAD /api/storage/stream (Tokenized HTTP 206 Range proxy keeping B2 private)
    if (action === 'stream') {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return jsonResp({ code: 'method_not_allowed', error: 'Use GET or HEAD /api/storage/stream.' }, 405, cors);
      }
      if (!storageConfig.configured) {
        return jsonResp({ code: 'storage_not_configured', error: 'Storage is not configured.' }, 503, cors);
      }

      const token = url.searchParams.get('token')?.trim() ?? '';
      const payload = await verifyProxyStreamToken(token, env);
      if (!payload) {
        return jsonResp(
          { code: 'expired_or_invalid_token', error: 'Playback link expired or invalid. Refreshing playback...' },
          401,
          cors
        );
      }

      if (supa && payload.uid !== 'guest' && isValidUuid(payload.uid)) {
        const profiles = await supaGetJson<Array<{ banned?: boolean; is_disabled?: boolean }>>(
          supa,
          `profiles?id=eq.${encodeURIComponent(payload.uid)}&select=banned,is_disabled`
        );
        if (profiles?.[0]?.banned || profiles?.[0]?.is_disabled) {
          return jsonResp({ code: 'account_banned', error: 'Account suspended.' }, 403, cors);
        }
      }

      const rawRange = request.headers.get('range');
      const safeRange = rawRange ? validateRangeHeader(rawRange) ?? undefined : undefined;
      const upstream = await fetchMediaRange({
        objectPath: payload.objectPath,
        rangeHeader: safeRange,
        method: request.method === 'HEAD' ? 'HEAD' : 'GET',
        config: storageConfig,
        env,
      });

      if (!upstream.ok && upstream.status !== 206) {
        if (upstream.status === 416) {
          const rangeHeaders = new Headers(cors);
          rangeHeaders.set('Cache-Control', PRIVATE_PROXY_CACHE_CONTROL);
          rangeHeaders.set('X-Content-Type-Options', 'nosniff');
          rangeHeaders.set('Accept-Ranges', 'bytes');
          if (upstream.headers.get('content-range')) {
            rangeHeaders.set('Content-Range', upstream.headers.get('content-range')!);
          }
          return new Response(null, { status: 416, headers: rangeHeaders });
        }
        return jsonResp(
          { code: 'origin_fetch_failed', error: `Unable to fetch media stream (HTTP ${upstream.status}).` },
          upstream.status === 404 ? 404 : 502,
          cors
        );
      }

      const contentLength = Number(upstream.headers.get('content-length') ?? '0') || 0;
      const cacheStatus = (upstream.headers.get('x-cache') || upstream.headers.get('cache-status') || '').toLowerCase();
      const isHit = cacheStatus.includes('hit');

      // Log measured origin egress & Class B op asynchronously (best-effort)
      if (supa && request.method === 'GET') {
        void incrementDailyStorageUsage(supa, {
          originBytes: contentLength,
          classBOps: 1,
          cacheHits: isHit ? 1 : 0,
          cacheMisses: cacheStatus && !isHit ? 1 : 0,
        });
      }

      const outHeaders = new Headers(cors);
      outHeaders.set('Cache-Control', PRIVATE_PROXY_CACHE_CONTROL);
      outHeaders.set('X-Content-Type-Options', 'nosniff');
      outHeaders.set('Accept-Ranges', 'bytes');
      outHeaders.set('Content-Type', upstream.headers.get('content-type') || inferMimeFromObjectPath(payload.objectPath));
      if (upstream.headers.get('content-length')) {
        outHeaders.set('Content-Length', upstream.headers.get('content-length')!);
      }
      if (upstream.headers.get('content-range')) {
        outHeaders.set('Content-Range', upstream.headers.get('content-range')!);
      }
      if (upstream.headers.get('etag')) {
        outHeaders.set('ETag', upstream.headers.get('etag')!);
      }

      return new Response(request.method === 'HEAD' ? null : upstream.body, {
        status: upstream.status,
        headers: outHeaders,
      });
    }

    // 6. GET /api/storage/admin-usage (Admin ONLY)
    if (action === 'admin-usage') {
      if (request.method !== 'GET') {
        return jsonResp({ code: 'method_not_allowed', error: 'Use GET /api/storage/admin-usage.' }, 405, cors);
      }
      if (!supa) return jsonResp({ code: 'server_not_configured', error: 'Supabase not configured.' }, 503, cors);
      const authRes = await verifyBearerUser(request, supa);
      if (authRes.error) return jsonResp({ code: authRes.error.code, error: authRes.error.message }, authRes.error.status, cors);
      if (!authRes.user?.isAdmin) return jsonResp({ code: 'forbidden', error: 'Admin access required.' }, 403, cors);

      const [limits, usageTotals, migrations, supersededObjects] = await Promise.all([
        loadStorageLimitsFromDb(supa, env),
        loadMeasuredStorageUsage(supa),
        listRecentMigrationRuns(supa),
        listSupersededStorageObjects(supa, 100),
      ]);
      const summary = evaluateStorageUsage(usageTotals, limits);
      return jsonResp(
        {
          ok: true,
          config: getStorageConfigSummary(env),
          limits,
          usage: summary,
          hasDatabaseTelemetry: usageTotals.hasDatabaseTelemetry,
          recentMigrations: migrations,
          supersededObjects,
          freePlanNotes: [
            'Backblaze B2 Free Tier reference: 10 GB storage, 1 GB/day egress, 2,500 Class B & 2,500 Class C transactions/day.',
            'Gcore CDN Free Tier reference: 1 TB/mo traffic, 1B requests/mo. Basic Origin Shielding availability varies by PoP; verify in Gcore dashboard.',
            'If Gcore Secure Token signing is disabled on your plan, Dhruv Tales automatically serves premium media through /api/storage/stream with expiring HMAC tokens so your B2 bucket stays strictly private.',
          ],
        },
        200,
        cors
      );
    }

    // 7. POST /api/storage/admin-settings (Admin ONLY)
    if (action === 'admin-settings') {
      if (request.method !== 'POST') {
        return jsonResp({ code: 'method_not_allowed', error: 'Use POST /api/storage/admin-settings.' }, 405, cors);
      }
      if (!supa) return jsonResp({ code: 'server_not_configured', error: 'Supabase not configured.' }, 503, cors);
      const authRes = await verifyBearerUser(request, supa);
      if (authRes.error) return jsonResp({ code: authRes.error.code, error: authRes.error.message }, authRes.error.status, cors);
      if (!authRes.user?.isAdmin) return jsonResp({ code: 'forbidden', error: 'Admin access required.' }, 403, cors);

      const body = await readJsonBody(request);
      const saved = await saveStorageLimitsToDb(supa, body, authRes.user.uid);
      if (!saved.ok) {
        return jsonResp({ code: 'save_failed', error: saved.error ?? 'Failed to save storage limits.' }, 400, cors);
      }
      return jsonResp({ ok: true, limits: saved.limits }, 200, cors);
    }

    // 8. POST /api/storage/admin-migrate (Admin ONLY, dry-run or live resumable)
    if (action === 'admin-migrate') {
      if (request.method !== 'POST') {
        return jsonResp({ code: 'method_not_allowed', error: 'Use POST /api/storage/admin-migrate.' }, 405, cors);
      }
      if (!supa) return jsonResp({ code: 'server_not_configured', error: 'Supabase not configured.' }, 503, cors);
      const authRes = await verifyBearerUser(request, supa);
      if (authRes.error) return jsonResp({ code: authRes.error.code, error: authRes.error.message }, authRes.error.status, cors);
      if (!authRes.user?.isAdmin) return jsonResp({ code: 'forbidden', error: 'Admin access required.' }, 403, cors);

      const body = await readJsonBody(request);
      const dryRun = body.dryRun !== false; // Safe default: dry-run unless explicitly false
      const prefix = typeof body.prefix === 'string' ? body.prefix.trim() : undefined;
      const alreadyMigratedKeys = Array.isArray(body.alreadyMigratedKeys)
        ? body.alreadyMigratedKeys.filter((k): k is string => typeof k === 'string')
        : [];
      const maxObjects =
        typeof body.maxObjects === 'number' && Number.isFinite(body.maxObjects) ? body.maxObjects : 50;

      const destObj =
        body.destination && typeof body.destination === 'object'
          ? (body.destination as Record<string, unknown>)
          : {};

      const destinationConfig = resolveStorageConfig({
        STORAGE_PROVIDER: destObj.provider,
        STORAGE_ENDPOINT: destObj.endpoint,
        STORAGE_REGION: destObj.region,
        STORAGE_BUCKET: destObj.bucket,
        STORAGE_ACCESS_KEY: destObj.accessKey,
        STORAGE_SECRET_KEY: destObj.secretKey,
        STORAGE_FORCE_PATH_STYLE: destObj.forcePathStyle,
      });

      const result = await migrateMedia({
        sourceConfig: storageConfig,
        destinationConfig,
        prefix,
        dryRun,
        alreadyMigratedKeys,
        maxObjects,
      });

      await recordMigrationRunInDb(supa, {
        startedByUid: authRes.user.uid,
        sourceProvider: result.sourceProvider,
        sourceBucket: result.sourceBucket,
        destinationProvider: result.destinationProvider,
        destinationBucket: result.destinationBucket,
        dryRun: result.dryRun,
        status: result.failedCount > 0 ? 'partial' : 'completed',
        totalScanned: result.totalScanned,
        copiedCount: result.copiedCount,
        skippedCount: result.skippedCount,
        failedCount: result.failedCount,
        bytesTransferred: result.totalBytesTransferred,
        migratedKeys: result.migratedKeys,
        summary: {
          verifiedCount: result.verifiedCount,
          wouldCopyCount: result.wouldCopyCount,
          readyToSwitchConfig: result.readyToSwitchConfig,
          deletedSourceObjects: false,
        },
      });

      return jsonResp({ ok: true, result }, 200, cors);
    }

    return jsonResp({ code: 'not_found', error: `Storage action "${action}" not found.` }, 404, cors);
  } catch (err) {
    if (err instanceof StorageServiceError) {
      return jsonResp({ code: err.code, error: err.message }, err.status, cors);
    }
    console.error(`[api/storage/${action}] Unexpected error:`, err);
    return jsonResp(
      { code: 'internal_error', error: err instanceof Error ? err.message : 'Storage request failed.' },
      500,
      cors
    );
  }
}
