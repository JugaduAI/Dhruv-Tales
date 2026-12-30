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
import {
  parseStrictNonNegativeRevision,
  resolveEpisodeOptionalFieldUpdates,
} from '../adminCmsCore.js';
import { validateRangeHeader } from '../mediaProxySecurity.js';
import { PRIVATE_PROXY_CACHE_CONTROL } from './cdnSigner.js';
import { purgeGcoreCdnPaths } from './cdnPurge.js';
import {
  classifySlotKind,
  computeStorageUsageBreakdown,
  detectStorageInconsistencies,
  formatFriendlyMediaLabel,
  isEligibleForManualDeletion,
  isEligibleForRestore,
  mapStatusLabel,
} from './mediaManagerPure.js';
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
  deleteMediaAllVersions,
  fetchMediaRange,
  formatStorageHttpError,
  generateSignedUrl,
  generateUploadUrl,
  getMediaMetadata,
  migrateMedia,
  parseContentRangeTotalSize,
  readBoundedPrefixBytes,
  StorageServiceError,
} from './storageService.js';
import {
  beginMediaDeletionRpc,
  commitEpisodeMediaSelectionRpc,
  confirmStorageObjectAtomic,
  finalizeMediaDeletionRpc,
  getActiveObjectsForSlotPrefix,
  getMediaDeletionOperationById,
  getMediaMetadataHealthSummaryRpc,
  getStorageObjectById,
  getStorageObjectStatusByPath,
  getStorageReconciliationIssuesRpc,
  getStorageUsageSummaryRpc,
  incrementDailyStorageUsage,
  listExistingVersionsForSlotPrefix,
  listManagedStorageObjects,
  listManagedStorageObjectsPageRpc,
  listMediaAuditLogs,
  listMediaDeletionOperations,
  listMediaMissingDurationPageRpc,
  listRecentMigrationRuns,
  listSupersededStorageObjects,
  loadMeasuredStorageUsage,
  loadMediaLookupContext,
  loadStorageLimitsFromDb,
  manuallyReconcileStorageObjectRpc,
  reconcileStorageAssociationsRpc,
  recordMigrationRunInDb,
  recordStorageObjectInDb,
  restoreStorageObjectVersionRpc,
  saveEpisodeWithMediaAtomicRpc,
  saveStorageLimitsToDb,
  updateStorageObjectDurationRpc,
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
      const stageOnly = body.stageOnly === true && !syncMediaRef;

      // Authoritative owner MUST come from the parent story (never attribute
      // an Admin upload for a creator story to the Admin's own UID).
      const storyOwnerUid =
        typeof ownership.story?.creator_owner_uid === 'string' && ownership.story.creator_owner_uid.trim()
          ? ownership.story.creator_owner_uid.trim()
          : authRes.user.uid;

      // 2. Execute atomic, slot-serialized PostgreSQL RPC transaction.
      const rawDurationSec =
        typeof body.durationSec === 'number' && Number.isFinite(body.durationSec) && body.durationSec > 0
          ? Math.max(1, Math.min(86400, Math.round(body.durationSec)))
          : null;
      const rawOriginalFileName =
        typeof body.originalFileName === 'string' && body.originalFileName.trim()
          ? body.originalFileName.trim().replace(/^.*[\\/]/, '').slice(0, 200)
          : null;

      const commitRes = await confirmStorageObjectAtomic(supa, {
        objectPath,
        storyId,
        episodeId,
        ownerUid: storyOwnerUid,
        uploadedByUid: authRes.user.uid,
        provider: storageConfig.provider,
        category,
        mimeType,
        sizeBytes: totalSizeBytes,
        etag,
        version,
        slotPrefix,
        issuedAtIso,
        syncMediaRef,
        stageOnly,
        ...(rawDurationSec !== null ? { durationSec: rawDurationSec } : {}),
        ...(rawOriginalFileName ? { originalFileName: rawOriginalFileName } : {}),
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
          status: commitRes.status,
          staged: commitRes.outcome === 'staged',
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
          ownerUid: storyOwnerUid,
          uploadedByUid: authRes.user.uid,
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

      // Unified managed-media protection for BOTH Admins and Creators.
      // Never allow legacy /api/storage/delete to remove active, managed,
      // or referenced media versions bypassing Media Manager safety checks.
      const rows = await supaGetJson<Array<{ id?: string; story_id?: string; owner_uid?: string; status?: string }>>(
        supa,
        `storage_objects?object_path=eq.${encodeURIComponent(objectPath)}&select=id,story_id,owner_uid,status&limit=5`
      );
      const matchedRow = rows?.[0];

      if (!authRes.user.isAdmin) {
        if (!matchedRow?.story_id) {
          return jsonResp({ code: 'forbidden', error: 'You can only delete your own uploaded media.' }, 403, cors);
        }
        const ownership = await verifyStoryOwnership(supa, matchedRow.story_id, authRes.user);
        if (!ownership.allowed) {
          return jsonResp({ code: 'forbidden', error: 'You can only delete media belonging to stories you currently own.' }, 403, cors);
        }
      }

      if (rows && rows.some((r) =>
        r.status === 'active' ||
        r.status === 'superseded' ||
        r.status === 'staged' ||
        r.status === 'pending_delete' ||
        r.status === 'delete_failed'
      )) {
        return jsonResp(
          {
            code: 'use_media_manager_delete',
            error:
              'Managed media versions must be deleted by database ID through Media Manager (/api/storage/delete-archived) so active and referenced files remain protected.',
          },
          409,
          cors
        );
      }

      // Extra safety guard even for unregistered paths: refuse if any episode or story references it
      const [epRefs, stRefs] = await Promise.all([
        supaGetJson<Array<{ id?: string }>>(
          supa,
          `episodes?or=(media_ref->>id.eq.${encodeURIComponent(objectPath)},audio_ref->>id.eq.${encodeURIComponent(objectPath)},video_media_ref->>id.eq.${encodeURIComponent(objectPath)})&select=id&limit=1`
        ),
        supaGetJson<Array<{ id?: string }>>(
          supa,
          `stories?or=(cover_url.eq.${encodeURIComponent(objectPath)},backdrop_url.eq.${encodeURIComponent(objectPath)})&select=id&limit=1`
        ),
      ]);
      if ((epRefs && epRefs.length > 0) || (stRefs && stRefs.length > 0)) {
        return jsonResp(
          {
            code: 'object_referenced',
            error: 'This file is still referenced by an episode or story and cannot be deleted.',
          },
          409,
          cors
        );
      }

      await deleteMedia({ objectPath, config: storageConfig, env });
      await recordStorageObjectInDb(supa, {
        objectPath,
        storyId: matchedRow?.story_id || 'deleted',
        ownerUid: matchedRow?.owner_uid || authRes.user.uid,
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

      // Block new playback authorization if the underlying object was deleted or is deleting
      const objStatus = await getStorageObjectStatusByPath(supa, s3Ref.id);
      if (objStatus === 'deleted' || objStatus === 'pending_delete') {
        return jsonResp(
          {
            code: 'media_deleted',
            error: 'This media file has been removed and is no longer available for playback.',
          },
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

      const [limitsSettled, usageSettled, migrationsSettled, supersededSettled] = await Promise.allSettled([
        loadStorageLimitsFromDb(supa, env),
        loadMeasuredStorageUsage(supa),
        listRecentMigrationRuns(supa),
        listSupersededStorageObjects(supa, 100),
      ]);
      const limitsOk = limitsSettled.status === 'fulfilled';
      const usageOk = usageSettled.status === 'fulfilled';
      const migrationsOk = migrationsSettled.status === 'fulfilled';
      const supersededOk = supersededSettled.status === 'fulfilled';

      const limits = limitsOk
        ? limitsSettled.value
        : await loadStorageLimitsFromDb(null, env);
      const usageTotals = usageOk
        ? usageSettled.value
        : {
            storageUsedBytes: 0,
            dailyOriginBandwidthBytes: 0,
            dailyClassBOps: 0,
            dailyClassCOps: 0,
            monthlyCdnBandwidthBytes: 0,
            monthlyCdnRequests: 0,
            monthlyCacheHits: 0,
            monthlyCacheMisses: 0,
            hasDatabaseTelemetry: false,
          };
      const migrations = migrationsOk ? migrationsSettled.value : [];
      const supersededObjects = supersededOk ? supersededSettled.value : [];
      const summary = evaluateStorageUsage(usageTotals, limits);
      return jsonResp(
        {
          ok: true,
          config: getStorageConfigSummary(env),
          limits,
          usage: summary,
          hasDatabaseTelemetry: usageTotals.hasDatabaseTelemetry,
          telemetryStatus: {
            limitsOk,
            usageOk: usageOk && usageTotals.hasDatabaseTelemetry,
            migrationsOk,
            supersededOk,
          },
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

    // =========================================================================
    // Phase 3.3 — Creator Media Manager, Version History, Restore, Safe Delete
    // =========================================================================

    // 9. GET /api/storage/media-manager (Owning Creator sees own; Admin sees all/filtered)
    if (action === 'media-manager') {
      if (request.method !== 'GET') {
        return jsonResp({ code: 'method_not_allowed', error: 'Use GET /api/storage/media-manager.' }, 405, cors);
      }
      if (!supa) return jsonResp({ code: 'server_not_configured', error: 'Supabase not configured.' }, 503, cors);
      const authRes = await verifyBearerUser(request, supa);
      if (authRes.error) return jsonResp({ code: authRes.error.code, error: authRes.error.message }, authRes.error.status, cors);
      if (!authRes.user || !authRes.user.isCreator) {
        return jsonResp({ code: 'forbidden', error: 'Creator or Admin access required.' }, 403, cors);
      }

      const scopeOwnerUid = authRes.user.isAdmin
        ? (url.searchParams.get('ownerUid')?.trim() || undefined)
        : authRes.user.uid;
      const storyIdFilter = url.searchParams.get('storyId')?.trim() || undefined;
      const episodeIdFilter = url.searchParams.get('episodeId')?.trim() || undefined;
      const categoryFilter = url.searchParams.get('category')?.trim().toLowerCase() || '';
      const statusFilter = url.searchParams.get('status')?.trim().toLowerCase() || '';
      const search = (url.searchParams.get('search') ?? '').trim().toLowerCase();
      const sortBy = (url.searchParams.get('sort') ?? 'newest').trim().toLowerCase();
      const page = Math.max(1, Number(url.searchParams.get('page') ?? '1') || 1);
      const pageSize = Math.min(100, Math.max(5, Number(url.searchParams.get('pageSize') ?? '25') || 25));

      // Prefer true PostgreSQL-level paginated RPC (scales far beyond 1,500 rows)
      const pageRpc = await listManagedStorageObjectsPageRpc(supa, {
        ownerUid: scopeOwnerUid ?? null,
        storyId: storyIdFilter ?? null,
        episodeId: episodeIdFilter ?? null,
        category: categoryFilter && categoryFilter !== 'all' ? categoryFilter : null,
        status: statusFilter && statusFilter !== 'all' ? statusFilter : null,
        search: search || null,
        sort: sortBy,
        page,
        pageSize,
      });

      if (pageRpc.ok) {
        const rawItems = Array.isArray(pageRpc.data.items)
          ? (pageRpc.data.items as Array<Record<string, unknown>>)
          : [];
        const rawStories = Array.isArray(pageRpc.data.stories)
          ? (pageRpc.data.stories as Array<Record<string, unknown>>)
          : [];
        const pagination =
          pageRpc.data.pagination && typeof pageRpc.data.pagination === 'object'
            ? (pageRpc.data.pagination as Record<string, unknown>)
            : { page, pageSize, totalItems: rawItems.length, totalPages: 1 };

        const items = rawItems.map((r) => {
          const objectPath = String(r.objectPath ?? '');
          const category = String(r.category ?? 'audio');
          const version = Math.max(1, Number(r.version ?? 1) || 1);
          const episodeId = typeof r.episodeId === 'string' && r.episodeId ? r.episodeId : null;
          const episodeNumber = typeof r.episodeNumber === 'number' ? r.episodeNumber : null;
          const status = String(r.status ?? 'active');
          const isReferenced = r.isReferenced === true;
          const needsReconciliation = r.needsReconciliation === true;
          const slotKind = classifySlotKind(objectPath);
          const friendlyName = formatFriendlyMediaLabel({
            originalFileName: typeof r.originalFileName === 'string' ? r.originalFileName : null,
            category,
            version,
            episodeNumber,
            objectPath,
            slotKind,
          });
          return {
            id: String(r.id ?? ''),
            storyId: String(r.storyId ?? ''),
            storyTitle: String(r.storyTitle ?? 'Untitled Story'),
            storyTitleHi: String(r.storyTitleHi ?? r.storyTitle ?? ''),
            episodeId,
            episodeNumber,
            episodeTitle: typeof r.episodeTitle === 'string' ? r.episodeTitle : null,
            episodeTitleHi: typeof r.episodeTitleHi === 'string' ? r.episodeTitleHi : null,
            ownerUid: typeof r.ownerUid === 'string' ? r.ownerUid : null,
            uploadedByUid: typeof r.uploadedByUid === 'string' ? r.uploadedByUid : null,
            ownerLabel: String(r.ownerLabel ?? 'Creator'),
            category,
            slotKind,
            mimeType: String(r.mimeType ?? 'application/octet-stream'),
            friendlyName,
            version,
            sizeBytes: typeof r.sizeBytes === 'number' && Number.isFinite(r.sizeBytes) ? r.sizeBytes : null,
            durationSec: typeof r.durationSec === 'number' && r.durationSec > 0 ? Math.round(r.durationSec) : null,
            status,
            statusLabel: mapStatusLabel(status),
            isReferenced,
            needsReconciliation,
            reconciliationNote: typeof r.reconciliationNote === 'string' ? r.reconciliationNote : null,
            canPreview:
              status !== 'deleted' &&
              status !== 'pending_delete' &&
              (category === 'audio' || category === 'video' || category === 'thumbnail'),
            canRestore: isEligibleForRestore(status, {
              category,
              slotKind,
              episodeId,
              needsReconciliation,
            }),
            canDelete: isEligibleForManualDeletion(status) && !isReferenced,
            deletionError: typeof r.deletionError === 'string' ? r.deletionError : null,
            deletionAttempts: Math.max(0, Number(r.deletionAttempts ?? 0) || 0),
            createdAt: String(r.createdAt ?? ''),
            updatedAt: String(r.updatedAt ?? ''),
            lastRestoredAt: typeof r.lastRestoredAt === 'string' ? r.lastRestoredAt : null,
          };
        });

        return jsonResp(
          {
            ok: true,
            scope: authRes.user.isAdmin && !scopeOwnerUid ? 'platform' : 'creator',
            phase33ColumnsAvailable: true,
            stories: rawStories,
            items,
            pagination,
            permanentRetentionNotice:
              'Retained active, archived, and pending-save versions are kept safely until you manually delete an unused version.',
          },
          200,
          cors
        );
      }

      if (pageRpc.code !== 'migration_missing') {
        return jsonResp(
          { ok: false, code: 'media_list_failed', error: pageRpc.error },
          pageRpc.status >= 400 ? pageRpc.status : 503,
          cors
        );
      }

      // Pre-migration fallback ONLY when Phase 3.3 SQL RPC is not installed yet
      const [objRes, lookup] = await Promise.all([
        listManagedStorageObjects(supa, {
          ownerUid: scopeOwnerUid,
          storyId: storyIdFilter,
          episodeId: episodeIdFilter,
          includeDeleted: false,
          limit: 1500,
        }),
        loadMediaLookupContext(supa, scopeOwnerUid),
      ]);

      if (!objRes.ok) {
        return jsonResp(
          { ok: false, code: 'media_list_failed', error: objRes.error },
          objRes.status && objRes.status >= 400 ? objRes.status : 503,
          cors
        );
      }

      const storyMap = new Map(lookup.stories.map((s) => [s.id, s]));
      const epMap = new Map(lookup.episodes.map((e) => [e.id, e]));

      const referencedPaths = new Set<string>();
      for (const ep of lookup.episodes) {
        if (ep.audioRefId) referencedPaths.add(ep.audioRefId);
        if (ep.videoRefId) referencedPaths.add(ep.videoRefId);
        if (ep.mediaRefId) referencedPaths.add(ep.mediaRefId);
      }
      for (const st of lookup.stories) {
        if (st.coverUrl) referencedPaths.add(st.coverUrl);
      }

      const items = objRes.rows
        .filter((row) => {
          if (categoryFilter && categoryFilter !== 'all' && row.category !== categoryFilter) return false;
          if (statusFilter && statusFilter !== 'all') {
            if (statusFilter === 'archived' && row.status !== 'superseded') return false;
            else if (
              statusFilter === 'unassigned' &&
              !(row.episodeId === null && (row.status === 'staged' || row.status === 'superseded' || row.status === 'delete_failed'))
            )
              return false;
            else if (statusFilter !== 'archived' && statusFilter !== 'unassigned' && row.status !== statusFilter)
              return false;
          }
          if (search) {
            const st = storyMap.get(row.storyId);
            const ep = row.episodeId ? epMap.get(row.episodeId) : undefined;
            const label = formatFriendlyMediaLabel({
              originalFileName: row.originalFileName,
              category: row.category,
              version: row.version,
              episodeNumber: ep?.episodeNumber ?? null,
              objectPath: row.objectPath,
            });
            const hay = `${label} ${st?.title ?? ''} ${st?.titleHi ?? ''} ${ep?.title ?? ''} ${ep?.titleHi ?? ''} v${row.version} ${row.category}`.toLowerCase();
            if (!hay.includes(search)) return false;
          }
          return true;
        })
        .map((row) => {
          const st = storyMap.get(row.storyId);
          const ep = row.episodeId ? epMap.get(row.episodeId) : undefined;
          const slotKind = classifySlotKind(row.objectPath);
          const isReferenced = referencedPaths.has(row.objectPath);
          const needsReconciliation = row.needsReconciliation === true;
          const friendlyName = formatFriendlyMediaLabel({
            originalFileName: row.originalFileName,
            category: row.category,
            version: row.version,
            episodeNumber: ep?.episodeNumber ?? null,
            objectPath: row.objectPath,
            slotKind,
          });
          return {
            id: row.id,
            storyId: row.storyId,
            storyTitle: st?.title ?? 'Untitled Story',
            storyTitleHi: st?.titleHi ?? st?.title ?? '',
            episodeId: row.episodeId,
            episodeNumber: ep?.episodeNumber ?? null,
            episodeTitle: ep?.title ?? null,
            episodeTitleHi: ep?.titleHi ?? null,
            ownerUid: row.ownerUid,
            uploadedByUid: row.uploadedByUid ?? null,
            ownerLabel: row.ownerUid ? lookup.ownerLabels[row.ownerUid] ?? 'Creator' : 'Creator',
            category: row.category,
            slotKind,
            mimeType: row.mimeType,
            friendlyName,
            version: row.version,
            sizeBytes: row.sizeBytes,
            durationSec: row.durationSec,
            status: row.status,
            statusLabel: mapStatusLabel(row.status),
            isReferenced,
            needsReconciliation,
            reconciliationNote: row.reconciliationNote ?? null,
            canPreview: row.status !== 'deleted' && row.status !== 'pending_delete' && (row.category === 'audio' || row.category === 'video' || row.category === 'thumbnail'),
            canRestore: isEligibleForRestore(row.status, {
              category: row.category,
              slotKind,
              episodeId: row.episodeId,
              needsReconciliation,
            }),
            canDelete: isEligibleForManualDeletion(row.status) && !isReferenced,
            deletionError: row.deletionError,
            deletionAttempts: row.deletionAttempts,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
            lastRestoredAt: row.lastRestoredAt,
          };
        });

      items.sort((a, b) => {
        if (sortBy === 'oldest') return (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0);
        if (sortBy === 'version') return b.version - a.version || (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0);
        if (sortBy === 'size') return (b.sizeBytes ?? -1) - (a.sizeBytes ?? -1);
        return (Date.parse(b.updatedAt || b.createdAt) || 0) - (Date.parse(a.updatedAt || a.createdAt) || 0);
      });

      const totalItems = items.length;
      const start = (page - 1) * pageSize;
      const pagedItems = items.slice(start, start + pageSize);

      const storySummaries = lookup.stories
        .filter((s) => !s.isDeleted || objRes.rows.some((r) => r.storyId === s.id))
        .map((s) => {
          const storyRows = objRes.rows.filter((r) => r.storyId === s.id);
          const storyEps = lookup.episodes
            .filter((e) => e.storyId === s.id && !e.isDeleted)
            .sort((a, b) => a.episodeNumber - b.episodeNumber)
            .map((e) => {
              const epRows = storyRows.filter((r) => r.episodeId === e.id);
              return {
                id: e.id,
                episodeNumber: e.episodeNumber,
                title: e.title,
                titleHi: e.titleHi,
                durationSec: e.durationSec,
                audioDurationSec: e.audioDurationSec,
                videoDurationSec: e.videoDurationSec,
                audioCount: epRows.filter((r) => r.category === 'audio').length,
                videoCount: epRows.filter((r) => r.category === 'video').length,
                archivedCount: epRows.filter((r) => r.status === 'superseded').length,
                totalBytes: epRows.reduce((sum, r) => sum + (r.sizeBytes && r.sizeBytes > 0 ? r.sizeBytes : 0), 0),
              };
            });
          return {
            id: s.id,
            title: s.title,
            titleHi: s.titleHi,
            ownerUid: s.ownerUid,
            ownerLabel: s.ownerUid ? lookup.ownerLabels[s.ownerUid] ?? 'Creator' : 'Creator',
            episodeCount: storyEps.length,
            fileCount: storyRows.length,
            archivedCount: storyRows.filter((r) => r.status === 'superseded').length,
            totalBytes: storyRows.reduce((sum, r) => sum + (r.sizeBytes && r.sizeBytes > 0 ? r.sizeBytes : 0), 0),
            episodes: storyEps,
          };
        })
        .sort((a, b) => b.fileCount - a.fileCount || a.title.localeCompare(b.title));

      return jsonResp(
        {
          ok: true,
          scope: authRes.user.isAdmin && !scopeOwnerUid ? 'platform' : 'creator',
          phase33ColumnsAvailable: objRes.phase33ColumnsAvailable,
          stories: storySummaries,
          items: pagedItems,
          pagination: {
            page,
            pageSize,
            totalItems,
            totalPages: Math.max(1, Math.ceil(totalItems / pageSize)),
          },
          permanentRetentionNotice:
            'Retained active, archived, and pending-save versions are kept safely until you manually delete an unused version.',
        },
        200,
        cors
      );
    }

    // 10. GET /api/storage/storage-usage (Creator sees ONLY actual measured usage — ZERO quotas!)
    if (action === 'storage-usage') {
      if (request.method !== 'GET') {
        return jsonResp({ code: 'method_not_allowed', error: 'Use GET /api/storage/storage-usage.' }, 405, cors);
      }
      if (!supa) return jsonResp({ code: 'server_not_configured', error: 'Supabase not configured.' }, 503, cors);
      const authRes = await verifyBearerUser(request, supa);
      if (authRes.error) return jsonResp({ code: authRes.error.code, error: authRes.error.message }, authRes.error.status, cors);
      if (!authRes.user || !authRes.user.isCreator) {
        return jsonResp({ code: 'forbidden', error: 'Creator or Admin access required.' }, 403, cors);
      }

      const scopeOwnerUid = authRes.user.isAdmin
        ? (url.searchParams.get('ownerUid')?.trim() || authRes.user.uid)
        : authRes.user.uid;

      const [summaryRpc, opsRes] = await Promise.all([
        getStorageUsageSummaryRpc(supa, scopeOwnerUid),
        listMediaDeletionOperations(supa, { ownerUid: scopeOwnerUid, limit: 50 }),
      ]);

      if (summaryRpc.ok) {
        const s = summaryRpc.summary;
        // Strictly NO quota, limit, remaining, percent, or upgrade fields returned to creators!
        return jsonResp(
          {
            ok: true,
            phase33ColumnsAvailable: true,
            usage: {
              activeAudioBytes: Number(s.activeAudioBytes ?? 0) || 0,
              activeVideoBytes: Number(s.activeVideoBytes ?? 0) || 0,
              archivedAudioBytes: Number(s.archivedAudioBytes ?? 0) || 0,
              archivedVideoBytes: Number(s.archivedVideoBytes ?? 0) || 0,
              stagedBytes: Number(s.stagedBytes ?? 0) || 0,
              otherMediaBytes: Number(s.otherMediaBytes ?? 0) || 0,
              totalUsedBytes: Number(s.totalUsedBytes ?? 0) || 0,
              reclaimableArchivedBytes: Number(s.reclaimableArchivedBytes ?? 0) || 0,
              pendingDeletionBytes: Number(s.pendingDeletionBytes ?? 0) || 0,
              activeFileCount: Number(s.activeFileCount ?? 0) || 0,
              archivedFileCount: Number(s.archivedFileCount ?? 0) || 0,
              stagedFileCount: Number(s.stagedFileCount ?? 0) || 0,
              pendingDeletionCount: Number(s.pendingDeletionCount ?? 0) || 0,
              deletedExcludedCount: Number(s.deletedExcludedCount ?? 0) || 0,
              missingSizeCount: Number(s.missingSizeCount ?? 0) || 0,
              needsReconciliationCount: Number(s.needsReconciliationCount ?? 0) || 0,
              distinctObjectCount: Number(s.distinctObjectCount ?? 0) || 0,
              byStory: Array.isArray(s.byStory) ? s.byStory : [],
              byEpisode: Array.isArray(s.byEpisode) ? s.byEpisode : [],
            },
            pendingOrFailedOperations: opsRes.ok
              ? opsRes.operations.filter((op) => op.status === 'failed' || op.status === 'pending' || op.status === 'storage_deleted')
              : [],
          },
          200,
          cors
        );
      }

      if (summaryRpc.code !== 'migration_missing') {
        return jsonResp({ ok: false, code: 'usage_lookup_failed', error: summaryRpc.error }, 503, cors);
      }

      const [objRes, lookup] = await Promise.all([
        listManagedStorageObjects(supa, { ownerUid: scopeOwnerUid, includeDeleted: true, limit: 2000 }),
        loadMediaLookupContext(supa, scopeOwnerUid),
      ]);

      if (!objRes.ok) {
        return jsonResp({ ok: false, code: 'usage_lookup_failed', error: objRes.error }, 503, cors);
      }

      const storyNames: Record<string, string> = {};
      for (const s of lookup.stories) storyNames[s.id] = s.title;
      const episodeMeta: Record<string, { title: string; episodeNumber: number }> = {};
      for (const e of lookup.episodes) episodeMeta[e.id] = { title: e.title, episodeNumber: e.episodeNumber };

      const breakdown = computeStorageUsageBreakdown(objRes.rows, {
        storyNames,
        episodeMeta,
        ownerLabels: lookup.ownerLabels,
      });

      return jsonResp(
        {
          ok: true,
          phase33ColumnsAvailable: objRes.phase33ColumnsAvailable,
          usage: {
            activeAudioBytes: breakdown.activeAudioBytes,
            activeVideoBytes: breakdown.activeVideoBytes,
            archivedAudioBytes: breakdown.archivedAudioBytes,
            archivedVideoBytes: breakdown.archivedVideoBytes,
            stagedBytes: breakdown.stagedBytes ?? 0,
            otherMediaBytes: breakdown.otherMediaBytes,
            totalUsedBytes: breakdown.totalUsedBytes,
            reclaimableArchivedBytes: breakdown.reclaimableArchivedBytes,
            pendingDeletionBytes: breakdown.pendingDeletionBytes,
            activeFileCount: breakdown.activeFileCount,
            archivedFileCount: breakdown.archivedFileCount,
            stagedFileCount: breakdown.stagedFileCount ?? 0,
            pendingDeletionCount: breakdown.pendingDeletionCount,
            deletedExcludedCount: breakdown.deletedExcludedCount,
            missingSizeCount: breakdown.missingSizeCount,
            needsReconciliationCount: breakdown.needsReconciliationCount ?? 0,
            distinctObjectCount: breakdown.distinctObjectCount,
            byStory: breakdown.byStory,
            byEpisode: breakdown.byEpisode,
          },
          pendingOrFailedOperations: opsRes.ok
            ? opsRes.operations.filter((op) => op.status === 'failed' || op.status === 'pending' || op.status === 'storage_deleted')
            : [],
        },
        200,
        cors
      );
    }

    // 11. POST /api/storage/archived-preview-url (Owning Creator / Admin ONLY; zero side effects!)
    if (action === 'archived-preview-url') {
      if (request.method !== 'POST') {
        return jsonResp({ code: 'method_not_allowed', error: 'Use POST /api/storage/archived-preview-url.' }, 405, cors);
      }
      if (!supa) return jsonResp({ code: 'server_not_configured', error: 'Supabase not configured.' }, 503, cors);
      if (!storageConfig.configured && !cdnConfig.signingConfigured) {
        return jsonResp({ code: 'storage_not_configured', error: 'Storage is not configured.' }, 503, cors);
      }

      const authRes = await verifyBearerUser(request, supa);
      if (authRes.error) return jsonResp({ code: authRes.error.code, error: authRes.error.message }, authRes.error.status, cors);
      if (!authRes.user || !authRes.user.isCreator) {
        return jsonResp({ code: 'forbidden', error: 'Creator or Admin access required.' }, 403, cors);
      }

      const body = await readJsonBody(request);
      const storageObjectId = typeof body.storageObjectId === 'string' ? body.storageObjectId.trim() : '';
      if (!isValidUuid(storageObjectId)) {
        return jsonResp({ code: 'invalid_request', error: 'Valid storageObjectId UUID is required.' }, 400, cors);
      }

      const objLookup = await getStorageObjectById(supa, storageObjectId);
      if (!objLookup.ok) {
        return jsonResp({ code: 'lookup_failed', error: objLookup.error }, 503, cors);
      }
      const obj = objLookup.row;
      if (!obj) {
        return jsonResp({ code: 'not_found', error: 'Media version not found.' }, 404, cors);
      }

      if (!authRes.user.isAdmin) {
        const ownership = await verifyStoryOwnership(supa, obj.storyId, authRes.user);
        if (!ownership.allowed) {
          return jsonResp({ code: 'forbidden', error: 'You can only preview media belonging to stories you currently own.' }, 403, cors);
        }
      }

      if (obj.status === 'deleted' || obj.status === 'pending_delete') {
        return jsonResp({ code: 'media_deleted', error: 'This version has been removed and cannot be previewed.' }, 404, cors);
      }

      if (!isValidRelativeObjectPath(obj.objectPath)) {
        return jsonResp({ code: 'invalid_object_path', error: 'Stored object path is invalid.' }, 400, cors);
      }

      // Short-lived private preview URL (120s). Does NOT touch plays, history, unlocks, balance, or earnings.
      if (cdnConfig.signingConfigured) {
        const signed = await generateSignedUrl({
          objectPath: obj.objectPath,
          ttlSec: 120,
          config: storageConfig,
          cdnConfig,
          env,
        });
        return jsonResp(
          {
            ok: true,
            url: signed.url,
            expiresAt: signed.expiresAt,
            delivery: 'cdn_signed',
            category: obj.category,
            mimeType: obj.mimeType || inferMimeFromObjectPath(obj.objectPath),
            version: obj.version,
            durationSec: obj.durationSec,
            isArchivedPreview: obj.status !== 'active',
          },
          200,
          cors
        );
      }

      const proxyTok = await mintProxyStreamToken(
        {
          episodeId: obj.episodeId || 'archived-preview',
          objectPath: obj.objectPath,
          uid: authRes.user.uid,
          format: obj.category === 'video' ? 'video' : 'audio',
        },
        env,
        120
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
          category: obj.category,
          mimeType: obj.mimeType || inferMimeFromObjectPath(obj.objectPath),
          version: obj.version,
          durationSec: obj.durationSec,
          isArchivedPreview: obj.status !== 'active',
        },
        200,
        cors
      );
    }

    // 12. POST /api/storage/restore-version (Atomic RPC with slot lock & B2 existence verification)
    if (action === 'restore-version') {
      if (request.method !== 'POST') {
        return jsonResp({ code: 'method_not_allowed', error: 'Use POST /api/storage/restore-version.' }, 405, cors);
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
      const storageObjectId = typeof body.storageObjectId === 'string' ? body.storageObjectId.trim() : '';
      if (!isValidUuid(storageObjectId)) {
        return jsonResp({ code: 'invalid_request', error: 'Valid storageObjectId UUID is required.' }, 400, cors);
      }

      const expectedRevRes = parseStrictNonNegativeRevision(body.expectedRevision, 'Expected media revision');
      if (!expectedRevRes.valid) {
        return jsonResp({ code: expectedRevRes.code, error: expectedRevRes.error }, 400, cors);
      }
      if (!expectedRevRes.present) {
        return jsonResp(
          {
            code: 'missing_expected_revision',
            error: 'Expected media revision is required to restore a version safely.',
          },
          400,
          cors
        );
      }
      const expectedActivePath =
        typeof body.expectedActivePath === 'string' ? body.expectedActivePath.trim() : null;

      // Resolve object strictly from DB (never trust raw client paths)
      const objLookup = await getStorageObjectById(supa, storageObjectId);
      if (!objLookup.ok) {
        return jsonResp({ code: 'lookup_failed', error: objLookup.error }, 503, cors);
      }
      const obj = objLookup.row;
      if (!obj) {
        return jsonResp({ code: 'not_found', error: 'Media version record not found.' }, 404, cors);
      }

      if (!authRes.user.isAdmin) {
        const ownership = await verifyStoryOwnership(supa, obj.storyId, authRes.user);
        if (!ownership.allowed) {
          return jsonResp({ code: 'forbidden', error: 'You can only restore media versions for stories you currently own.' }, 403, cors);
        }
      }

      if (obj.status !== 'superseded') {
        return jsonResp(
          {
            code: obj.status === 'active' ? 'already_active' : 'object_not_restorable',
            error:
              obj.status === 'active'
                ? 'This version is already active.'
                : `Only archived versions can be restored (current status: ${mapStatusLabel(obj.status)}).`,
          },
          409,
          cors
        );
      }

      const slotKind = classifySlotKind(obj.objectPath);
      if (obj.category !== 'audio' && obj.category !== 'video' || slotKind !== 'episode') {
        return jsonResp(
          {
            code: 'restore_not_supported',
            error: 'Restore is currently supported for episode audio and video versions only.',
          },
          409,
          cors
        );
      }

      if (obj.needsReconciliation) {
        return jsonResp(
          {
            code: 'needs_reconciliation',
            error: 'This file has an unresolved or ambiguous episode link and cannot be restored until reconciled.',
          },
          409,
          cors
        );
      }

      if (!obj.episodeId) {
        return jsonResp(
          {
            code: 'missing_episode_link',
            error: 'This file is not linked to an episode record and cannot be restored.',
          },
          409,
          cors
        );
      }

      // Verify the physical B2 object still exists and is non-empty before modifying active DB state
      let meta;
      try {
        meta = await getMediaMetadata({ objectPath: obj.objectPath, config: storageConfig, env });
      } catch (err) {
        return jsonResp(
          {
            code: 'storage_verify_failed',
            retryable: true,
            error:
              err instanceof Error
                ? `Could not verify archived file in storage before restoring: ${err.message}`
                : 'Could not verify archived file in storage before restoring.',
          },
          503,
          cors
        );
      }

      if (!meta.exists || meta.sizeBytes <= 0) {
        return jsonResp(
          {
            code: 'b2_object_missing',
            error: 'This archived file is missing or empty in Backblaze B2 and cannot be restored.',
          },
          404,
          cors
        );
      }

      const rpcRes = await restoreStorageObjectVersionRpc(supa, {
        storageObjectId,
        actorUid: authRes.user.uid,
        actorEmail: authRes.user.email ?? '',
        actorIsAdmin: authRes.user.isAdmin,
        expectedRevision: expectedRevRes.value,
        expectedActivePath,
      });

      if (!rpcRes.ok) {
        return jsonResp({ ok: false, code: rpcRes.code, error: rpcRes.error }, rpcRes.status, cors);
      }

      if (rpcRes.data.idempotent !== true && rpcRes.data.episodeUpdated !== true) {
        return jsonResp(
          {
            ok: false,
            code: 'episode_update_failed',
            error: 'Restore could not update the episode media reference. No changes were applied.',
          },
          409,
          cors
        );
      }

      return jsonResp(
        {
          ok: true,
          ...rpcRes.data,
          invalidateCaches: true,
        },
        200,
        cors
      );
    }

    // 13. POST /api/storage/delete-archived (Single or bulk permanent versioned B2 deletion)
    if (action === 'delete-archived') {
      if (request.method !== 'POST') {
        return jsonResp({ code: 'method_not_allowed', error: 'Use POST /api/storage/delete-archived.' }, 405, cors);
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
      if (body.confirmPermanent !== true) {
        return jsonResp(
          {
            code: 'confirmation_required',
            error: 'Explicit permanent deletion confirmation is required.',
          },
          400,
          cors
        );
      }

      const rawIds = Array.isArray(body.storageObjectIds)
        ? body.storageObjectIds
        : typeof body.storageObjectId === 'string'
          ? [body.storageObjectId]
          : [];
      const uniqueIds = Array.from(
        new Set(rawIds.filter((x): x is string => typeof x === 'string' && isValidUuid(x.trim())).map((x) => x.trim()))
      ).slice(0, 25);

      if (uniqueIds.length === 0) {
        return jsonResp(
          { code: 'invalid_request', error: 'Provide at least one valid storageObjectId UUID.' },
          400,
          cors
        );
      }

      const results: Array<Record<string, unknown>> = [];
      let succeededCount = 0;
      let failedCount = 0;
      let skippedCount = 0;
      let freedBytes = 0;

      for (const storageObjectId of uniqueIds) {
        const beginRes = await beginMediaDeletionRpc(supa, {
          storageObjectId,
          actorUid: authRes.user.uid,
          actorIsAdmin: authRes.user.isAdmin,
        });

        if (!beginRes.ok) {
          failedCount += 1;
          results.push({
            storageObjectId,
            ok: false,
            code: beginRes.code,
            error: beginRes.error,
          });
          continue;
        }

        if (beginRes.data.alreadyDeleted === true) {
          skippedCount += 1;
          results.push({
            storageObjectId,
            ok: true,
            alreadyDeleted: true,
            status: 'deleted',
          });
          continue;
        }

        const operationId = String(beginRes.data.operationId ?? '');
        const objectPath = String(beginRes.data.objectPath ?? '');
        const sizeBytes = Number(beginRes.data.sizeBytes ?? 0) || 0;
        const alreadyStorageDeleted = beginRes.data.alreadyStorageDeleted === true;

        let versionsFound = 0;
        let versionsDeleted = 0;
        let deleteMarkersRemoved = 0;

        if (!alreadyStorageDeleted) {
          const b2Res = await deleteMediaAllVersions({
            objectPath,
            config: storageConfig,
            env,
          });
          versionsFound = b2Res.versionsFound;
          versionsDeleted = b2Res.versionsDeleted;
          deleteMarkersRemoved = b2Res.deleteMarkersRemoved;

          if (!b2Res.ok || !b2Res.verifiedRemoved) {
            const errMsg = [b2Res.error || 'Backblaze deletion failed.', b2Res.missingPermissionHint]
              .filter(Boolean)
              .join(' ');
            await finalizeMediaDeletionRpc(supa, {
              operationId,
              outcome: 'failed',
              actorUid: authRes.user.uid,
              actorEmail: authRes.user.email ?? '',
              versionsFound,
              versionsDeleted,
              deleteMarkersRemoved,
              b2VerifiedRemoved: false,
              cdnPurgeStatus: 'skipped',
              errorMessage: errMsg,
            });
            failedCount += 1;
            results.push({
              storageObjectId,
              operationId,
              ok: false,
              code: 'b2_delete_failed',
              error: errMsg,
              missingPermissionHint: b2Res.missingPermissionHint,
              retryable: true,
            });
            continue;
          }

          // Persist intermediate durable checkpoint once B2 physical removal is verified.
          // Always check checkpoint write outcome — never swallow failures!
          const checkpointRes = await finalizeMediaDeletionRpc(supa, {
            operationId,
            outcome: 'storage_deleted',
            actorUid: authRes.user.uid,
            actorEmail: authRes.user.email ?? '',
            versionsFound,
            versionsDeleted,
            deleteMarkersRemoved,
            b2VerifiedRemoved: true,
            cdnPurgeStatus: 'pending',
          });
          if (!checkpointRes.ok) {
            failedCount += 1;
            results.push({
              storageObjectId,
              operationId,
              ok: false,
              code: 'db_checkpoint_failed',
              recoverable: true,
              retryable: true,
              error:
                'Physical file was removed from Backblaze B2, but recording the checkpoint failed. Click Retry to safely complete the database update.',
            });
            continue;
          }
        }

        // Targeted Gcore CDN purge (never purges entire resource; honest if unconfigured)
        const purgeRes = await purgeGcoreCdnPaths([objectPath], env);

        const finalRes = await finalizeMediaDeletionRpc(supa, {
          operationId,
          outcome: 'completed',
          actorUid: authRes.user.uid,
          actorEmail: authRes.user.email ?? '',
          versionsFound,
          versionsDeleted,
          deleteMarkersRemoved,
          b2VerifiedRemoved: true,
          cdnPurgeStatus: purgeRes.status,
          isRecovery: alreadyStorageDeleted,
        });

        if (!finalRes.ok) {
          failedCount += 1;
          results.push({
            storageObjectId,
            operationId,
            ok: false,
            code: 'db_finalize_failed',
            recoverable: true,
            retryable: true,
            cdnPurgeStatus: purgeRes.status,
            error:
              'Physical file was removed from Backblaze B2, but finalizing the database record failed. Click Retry to safely complete the database update.',
          });
          continue;
        }

        succeededCount += 1;
        freedBytes += sizeBytes;
        results.push({
          storageObjectId,
          operationId,
          ok: true,
          status: 'deleted',
          freedBytes: sizeBytes,
          versionsFound,
          versionsDeleted,
          deleteMarkersRemoved,
          b2VerifiedRemoved: true,
          cdnPurgeStatus: purgeRes.status,
          cdnPurgeMessage: purgeRes.message,
        });
      }

      return jsonResp(
        {
          ok: failedCount === 0,
          totalRequested: uniqueIds.length,
          succeededCount,
          failedCount,
          skippedCount,
          freedBytes,
          results,
        },
        failedCount > 0 && succeededCount === 0 ? 502 : 200,
        cors
      );
    }

    // 14. POST /api/storage/retry-deletion (Continues an explicitly authorized failed/pending op ONLY)
    if (action === 'retry-deletion') {
      if (request.method !== 'POST') {
        return jsonResp({ code: 'method_not_allowed', error: 'Use POST /api/storage/retry-deletion.' }, 405, cors);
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
      const operationId = typeof body.operationId === 'string' ? body.operationId.trim() : '';
      if (!isValidUuid(operationId)) {
        return jsonResp({ code: 'invalid_request', error: 'Valid operationId UUID is required.' }, 400, cors);
      }

      const opLookup = await getMediaDeletionOperationById(supa, operationId);
      if (!opLookup.ok) return jsonResp({ code: 'lookup_failed', error: opLookup.error }, 503, cors);
      const op = opLookup.operation;
      if (!op) return jsonResp({ code: 'not_found', error: 'Deletion operation not found.' }, 404, cors);

      if (!authRes.user.isAdmin) {
        const ownership = await verifyStoryOwnership(supa, op.storyId, authRes.user);
        if (!ownership.allowed) {
          return jsonResp({ code: 'forbidden', error: 'Not authorized to retry this deletion operation.' }, 403, cors);
        }
      }

      if (op.status === 'completed') {
        return jsonResp({ ok: true, idempotent: true, operationId: op.id, status: 'completed' }, 200, cors);
      }

      if (!op.storageObjectId) {
        return jsonResp({ code: 'object_missing', error: 'Deletion operation is no longer linked to a storage record.' }, 409, cors);
      }

      // If B2 deletion was already verified, only finalize DB + CDN purge (idempotent recovery!)
      if (op.status === 'storage_deleted' || op.b2VerifiedRemoved) {
        const purgeRes = await purgeGcoreCdnPaths([op.objectPath], env);
        const fin = await finalizeMediaDeletionRpc(supa, {
          operationId: op.id,
          outcome: 'completed',
          actorUid: authRes.user.uid,
          actorEmail: authRes.user.email ?? '',
          versionsFound: op.versionsFound,
          versionsDeleted: op.versionsDeleted,
          deleteMarkersRemoved: op.deleteMarkersRemoved,
          b2VerifiedRemoved: true,
          cdnPurgeStatus: purgeRes.status,
          isRecovery: true,
        });
        if (!fin.ok) return jsonResp({ ok: false, code: fin.code, error: fin.error }, fin.status, cors);
        return jsonResp(
          {
            ok: true,
            recovered: true,
            operationId: op.id,
            status: 'completed',
            cdnPurgeStatus: purgeRes.status,
            cdnPurgeMessage: purgeRes.message,
          },
          200,
          cors
        );
      }

      const beginRes = await beginMediaDeletionRpc(supa, {
        storageObjectId: op.storageObjectId,
        actorUid: authRes.user.uid,
        actorIsAdmin: authRes.user.isAdmin,
        retryOperationId: op.id,
      });
      if (!beginRes.ok) {
        return jsonResp({ ok: false, code: beginRes.code, error: beginRes.error }, beginRes.status, cors);
      }

      const b2Res = await deleteMediaAllVersions({
        objectPath: op.objectPath,
        config: storageConfig,
        env,
      });

      if (!b2Res.ok || !b2Res.verifiedRemoved) {
        const errMsg = [b2Res.error || 'Backblaze deletion retry failed.', b2Res.missingPermissionHint]
          .filter(Boolean)
          .join(' ');
        await finalizeMediaDeletionRpc(supa, {
          operationId: op.id,
          outcome: 'failed',
          actorUid: authRes.user.uid,
          actorEmail: authRes.user.email ?? '',
          versionsFound: b2Res.versionsFound,
          versionsDeleted: b2Res.versionsDeleted,
          deleteMarkersRemoved: b2Res.deleteMarkersRemoved,
          b2VerifiedRemoved: false,
          cdnPurgeStatus: 'skipped',
          errorMessage: errMsg,
        });
        return jsonResp(
          {
            ok: false,
            code: 'b2_delete_failed',
            operationId: op.id,
            error: errMsg,
            missingPermissionHint: b2Res.missingPermissionHint,
          },
          502,
          cors
        );
      }

      const checkpointRes = await finalizeMediaDeletionRpc(supa, {
        operationId: op.id,
        outcome: 'storage_deleted',
        actorUid: authRes.user.uid,
        actorEmail: authRes.user.email ?? '',
        versionsFound: b2Res.versionsFound,
        versionsDeleted: b2Res.versionsDeleted,
        deleteMarkersRemoved: b2Res.deleteMarkersRemoved,
        b2VerifiedRemoved: true,
        cdnPurgeStatus: 'pending',
      });
      if (!checkpointRes.ok) {
        return jsonResp(
          {
            ok: false,
            code: 'db_checkpoint_failed',
            recoverable: true,
            retryable: true,
            operationId: op.id,
            error:
              'Physical file was removed from Backblaze B2, but recording the checkpoint failed. Retry to finalize safely.',
          },
          503,
          cors
        );
      }

      const purgeRes = await purgeGcoreCdnPaths([op.objectPath], env);
      const fin = await finalizeMediaDeletionRpc(supa, {
        operationId: op.id,
        outcome: 'completed',
        actorUid: authRes.user.uid,
        actorEmail: authRes.user.email ?? '',
        versionsFound: b2Res.versionsFound,
        versionsDeleted: b2Res.versionsDeleted,
        deleteMarkersRemoved: b2Res.deleteMarkersRemoved,
        b2VerifiedRemoved: true,
        cdnPurgeStatus: purgeRes.status,
        isRecovery: true,
      });

      if (!fin.ok) {
        return jsonResp({ ok: false, code: fin.code, recoverable: true, error: fin.error }, fin.status, cors);
      }

      return jsonResp(
        {
          ok: true,
          recovered: true,
          operationId: op.id,
          status: 'completed',
          versionsFound: b2Res.versionsFound,
          versionsDeleted: b2Res.versionsDeleted,
          deleteMarkersRemoved: b2Res.deleteMarkersRemoved,
          cdnPurgeStatus: purgeRes.status,
          cdnPurgeMessage: purgeRes.message,
        },
        200,
        cors
      );
    }

    // 15. GET /api/storage/admin-media-analytics (Admin ONLY — platform/creator/story/ops/audit/reconciliation)
    if (action === 'admin-media-analytics') {
      if (request.method !== 'GET') {
        return jsonResp({ code: 'method_not_allowed', error: 'Use GET /api/storage/admin-media-analytics.' }, 405, cors);
      }
      if (!supa) return jsonResp({ code: 'server_not_configured', error: 'Supabase not configured.' }, 503, cors);
      const authRes = await verifyBearerUser(request, supa);
      if (authRes.error) return jsonResp({ code: authRes.error.code, error: authRes.error.message }, authRes.error.status, cors);
      if (!authRes.user?.isAdmin) return jsonResp({ code: 'forbidden', error: 'Admin access required.' }, 403, cors);

      const [summaryRpc, issuesRpc, opsRes, auditHistory] = await Promise.all([
        getStorageUsageSummaryRpc(supa, null),
        getStorageReconciliationIssuesRpc(supa),
        listMediaDeletionOperations(supa, { limit: 150 }),
        listMediaAuditLogs(supa, 100),
      ]);

      if (summaryRpc.ok) {
        return jsonResp(
          {
            ok: true,
            phase33ColumnsAvailable: true,
            usage: summaryRpc.summary,
            deletionOperations: opsRes.ok ? opsRes.operations : [],
            deletionOpsTableMissing: !opsRes.ok && Boolean(opsRes.missingTable),
            auditHistory,
            inconsistencies: issuesRpc.ok ? issuesRpc.issues : [],
          },
          200,
          cors
        );
      }

      if (summaryRpc.code !== 'migration_missing') {
        return jsonResp({ ok: false, code: 'analytics_failed', error: summaryRpc.error }, 503, cors);
      }

      const [objRes, lookup] = await Promise.all([
        listManagedStorageObjects(supa, { includeDeleted: true, limit: 2000 }),
        loadMediaLookupContext(supa),
      ]);

      if (!objRes.ok) {
        return jsonResp({ ok: false, code: 'analytics_failed', error: objRes.error }, 503, cors);
      }

      const storyNames: Record<string, string> = {};
      for (const s of lookup.stories) storyNames[s.id] = s.title;
      const episodeMeta: Record<string, { title: string; episodeNumber: number }> = {};
      for (const e of lookup.episodes) episodeMeta[e.id] = { title: e.title, episodeNumber: e.episodeNumber };

      const usage = computeStorageUsageBreakdown(objRes.rows, {
        storyNames,
        episodeMeta,
        ownerLabels: lookup.ownerLabels,
      });

      const episodeReferencedPaths: Array<{ storyId: string; episodeId: string; objectPath: string }> = [];
      for (const ep of lookup.episodes) {
        for (const p of [ep.audioRefId, ep.videoRefId, ep.mediaRefId]) {
          if (p && p.startsWith('Dhruv-Tales/')) {
            episodeReferencedPaths.push({ storyId: ep.storyId, episodeId: ep.id, objectPath: p });
          }
        }
      }

      const inconsistencies = detectStorageInconsistencies(objRes.rows, {
        episodeReferencedPaths,
      });

      return jsonResp(
        {
          ok: true,
          phase33ColumnsAvailable: objRes.phase33ColumnsAvailable,
          usage,
          deletionOperations: opsRes.ok ? opsRes.operations : [],
          deletionOpsTableMissing: !opsRes.ok && Boolean(opsRes.missingTable),
          auditHistory,
          inconsistencies,
        },
        200,
        cors
      );
    }

    // 16. POST /api/storage/commit-episode-media (Atomic save-time linking & staged activation)
    if (action === 'commit-episode-media') {
      if (request.method !== 'POST') {
        return jsonResp({ code: 'method_not_allowed', error: 'Use POST /api/storage/commit-episode-media.' }, 405, cors);
      }
      if (!supa) return jsonResp({ code: 'server_not_configured', error: 'Supabase not configured.' }, 503, cors);
      const authRes = await verifyBearerUser(request, supa);
      if (authRes.error) return jsonResp({ code: authRes.error.code, error: authRes.error.message }, authRes.error.status, cors);
      if (!authRes.user || !authRes.user.isCreator) {
        return jsonResp({ code: 'forbidden', error: 'Creator or Admin access required.' }, 403, cors);
      }

      const body = await readJsonBody(request);
      const storyId = typeof body.storyId === 'string' ? body.storyId.trim() : '';
      const episodeId = typeof body.episodeId === 'string' ? body.episodeId.trim() : '';
      if (!isValidId(storyId) || !isValidId(episodeId)) {
        return jsonResp({ code: 'invalid_request', error: 'Valid storyId and episodeId are required.' }, 400, cors);
      }

      const ownership = await verifyStoryOwnership(supa, storyId, authRes.user);
      if (!ownership.exists) {
        return jsonResp({ code: 'not_found', error: 'Parent story not found.' }, 404, cors);
      }
      if (!ownership.allowed) {
        return jsonResp({ code: 'forbidden', error: 'You can only update media for stories you currently own.' }, 403, cors);
      }

      let audioObjectPath =
        typeof body.audioObjectPath === 'string' && body.audioObjectPath.trim()
          ? body.audioObjectPath.trim()
          : null;
      let videoObjectPath =
        typeof body.videoObjectPath === 'string' && body.videoObjectPath.trim()
          ? body.videoObjectPath.trim()
          : null;

      if (!audioObjectPath && typeof body.audioStorageObjectId === 'string' && body.audioStorageObjectId.trim()) {
        const audioId = body.audioStorageObjectId.trim();
        if (!isValidUuid(audioId)) {
          return jsonResp({ code: 'invalid_request', error: 'Invalid audioStorageObjectId.' }, 400, cors);
        }
        const lookup = await getStorageObjectById(supa, audioId);
        if (!lookup.ok) return jsonResp({ code: 'lookup_failed', error: lookup.error }, 503, cors);
        if (!lookup.row || lookup.row.storyId !== storyId || lookup.row.category !== 'audio') {
          return jsonResp({ code: 'not_found', error: 'Audio media record not found in this story.' }, 404, cors);
        }
        audioObjectPath = lookup.row.objectPath;
      }

      if (!videoObjectPath && typeof body.videoStorageObjectId === 'string' && body.videoStorageObjectId.trim()) {
        const videoId = body.videoStorageObjectId.trim();
        if (!isValidUuid(videoId)) {
          return jsonResp({ code: 'invalid_request', error: 'Invalid videoStorageObjectId.' }, 400, cors);
        }
        const lookup = await getStorageObjectById(supa, videoId);
        if (!lookup.ok) return jsonResp({ code: 'lookup_failed', error: lookup.error }, 503, cors);
        if (!lookup.row || lookup.row.storyId !== storyId || lookup.row.category !== 'video') {
          return jsonResp({ code: 'not_found', error: 'Video media record not found in this story.' }, 404, cors);
        }
        videoObjectPath = lookup.row.objectPath;
      }

      if (audioObjectPath && !isValidRelativeObjectPath(audioObjectPath)) {
        return jsonResp({ code: 'invalid_object_path', error: 'Invalid audio object path.' }, 400, cors);
      }
      if (videoObjectPath && !isValidRelativeObjectPath(videoObjectPath)) {
        return jsonResp({ code: 'invalid_object_path', error: 'Invalid video object path.' }, 400, cors);
      }

      const expectedAudioRevRes = parseStrictNonNegativeRevision(
        body.expectedAudioRevision,
        'Expected audio revision'
      );
      if (!expectedAudioRevRes.valid) {
        return jsonResp({ code: expectedAudioRevRes.code, error: expectedAudioRevRes.error }, 400, cors);
      }
      const expectedVideoRevRes = parseStrictNonNegativeRevision(
        body.expectedVideoRevision,
        'Expected video revision'
      );
      if (!expectedVideoRevRes.valid) {
        return jsonResp({ code: expectedVideoRevRes.code, error: expectedVideoRevRes.error }, 400, cors);
      }

      const commitRes = await commitEpisodeMediaSelectionRpc(supa, {
        storyId,
        episodeId,
        actorUid: authRes.user.uid,
        actorEmail: authRes.user.email ?? '',
        actorIsAdmin: authRes.user.isAdmin,
        audioObjectPath,
        videoObjectPath,
        audioDurationSec: typeof body.audioDurationSec === 'number' ? body.audioDurationSec : null,
        videoDurationSec: typeof body.videoDurationSec === 'number' ? body.videoDurationSec : null,
        episodeDurationSec: typeof body.episodeDurationSec === 'number' ? body.episodeDurationSec : null,
        expectedAudioRevision: expectedAudioRevRes.value,
        expectedVideoRevision: expectedVideoRevRes.value,
        expectedAudioPath:
          typeof body.expectedAudioPath === 'string' ? body.expectedAudioPath : null,
        expectedVideoPath:
          typeof body.expectedVideoPath === 'string' ? body.expectedVideoPath : null,
      });

      if (!commitRes.ok) {
        return jsonResp({ ok: false, code: commitRes.code, error: commitRes.error }, commitRes.status, cors);
      }

      return jsonResp({ ok: true, ...commitRes.data }, 200, cors);
    }

    // 16b. POST /api/storage/save-episode-atomic (Single-transaction episode create/update + media commit + OCC)
    if (action === 'save-episode-atomic') {
      if (request.method !== 'POST') {
        return jsonResp({ code: 'method_not_allowed', error: 'Use POST /api/storage/save-episode-atomic.' }, 405, cors);
      }
      if (!supa) return jsonResp({ code: 'server_not_configured', error: 'Supabase not configured.' }, 503, cors);
      const authRes = await verifyBearerUser(request, supa);
      if (authRes.error) return jsonResp({ code: authRes.error.code, error: authRes.error.message }, authRes.error.status, cors);
      if (!authRes.user || !authRes.user.isCreator) {
        return jsonResp({ code: 'forbidden', error: 'Creator or Admin access required.' }, 403, cors);
      }

      const body = await readJsonBody(request);
      const mode = body.mode === 'create' ? 'create' : body.mode === 'update' ? 'update' : null;
      const storyId = typeof body.storyId === 'string' ? body.storyId.trim() : '';
      const episodeId = typeof body.episodeId === 'string' ? body.episodeId.trim() : '';
      const title = typeof body.title === 'string' ? body.title.trim().slice(0, 160) : '';
      if (!mode || !isValidId(storyId) || !isValidId(episodeId) || !title) {
        return jsonResp(
          { code: 'invalid_request', error: 'Valid mode, storyId, episodeId, and title are required.' },
          400,
          cors
        );
      }

      const ownership = await verifyStoryOwnership(supa, storyId, authRes.user);
      if (!ownership.exists) {
        return jsonResp({ code: 'not_found', error: 'Parent story not found.' }, 404, cors);
      }
      if (!ownership.allowed) {
        return jsonResp({ code: 'forbidden', error: 'You can only save episodes for stories you currently own.' }, 403, cors);
      }

      const sanitizeRefInput = (raw: unknown): Record<string, unknown> | null => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
        const r = raw as Record<string, unknown>;
        const provider = r.provider === 's3' ? 's3' : r.provider === 'demo' ? 'demo' : null;
        const idVal = typeof r.id === 'string' ? r.id.trim().slice(0, 360) : '';
        const typeVal = r.type === 'video' ? 'video' : r.type === 'audio' ? 'audio' : null;
        if (!provider || !idVal || !typeVal) return null;
        if (provider === 's3' && idVal.startsWith('Dhruv-Tales/') && !isValidRelativeObjectPath(idVal)) {
          throw new StorageServiceError('Invalid media object path.', 'invalid_object_path', 400);
        }
        return { provider, id: idVal, type: typeVal };
      };

      const audioRef = sanitizeRefInput(body.audioRef);
      const videoRef = sanitizeRefInput(body.videoMediaRef ?? body.videoRef);
      const fieldUpdates = resolveEpisodeOptionalFieldUpdates(body, mode === 'update');

      const expectedAudioRevRes = parseStrictNonNegativeRevision(
        body.expectedAudioRevision,
        'Expected audio revision'
      );
      if (!expectedAudioRevRes.valid) {
        return jsonResp({ code: expectedAudioRevRes.code, error: expectedAudioRevRes.error }, 400, cors);
      }
      const expectedVideoRevRes = parseStrictNonNegativeRevision(
        body.expectedVideoRevision,
        'Expected video revision'
      );
      if (!expectedVideoRevRes.valid) {
        return jsonResp({ code: expectedVideoRevRes.code, error: expectedVideoRevRes.error }, 400, cors);
      }

      if (mode === 'update' && fieldUpdates.updateAudioSlot && !expectedAudioRevRes.present) {
        return jsonResp(
          {
            code: 'missing_expected_revision',
            error: 'Expected audio revision is required when modifying episode audio.',
          },
          400,
          cors
        );
      }
      if (mode === 'update' && fieldUpdates.updateVideoSlot && !expectedVideoRevRes.present) {
        return jsonResp(
          {
            code: 'missing_expected_revision',
            error: 'Expected video revision is required when modifying episode video.',
          },
          400,
          cors
        );
      }

      const saveRes = await saveEpisodeWithMediaAtomicRpc(supa, {
        mode,
        storyId,
        episodeId,
        actorUid: authRes.user.uid,
        actorEmail: authRes.user.email ?? '',
        actorIsAdmin: authRes.user.isAdmin,
        episodeNumber: Math.max(1, Math.min(500, Math.floor(Number(body.episodeNumber) || 1))),
        title,
        titleHi:
          typeof body.titleHi === 'string' && body.titleHi.trim()
            ? body.titleHi.trim().slice(0, 160)
            : title,
        description: typeof body.description === 'string' ? body.description.trim().slice(0, 600) : '',
        descriptionHi:
          typeof body.descriptionHi === 'string' && body.descriptionHi.trim()
            ? body.descriptionHi.trim().slice(0, 600)
            : typeof body.description === 'string'
              ? body.description.trim().slice(0, 600)
              : '',
        durationSec: Math.max(1, Math.min(86400, Math.round(Number(body.durationSec) || 180))),
        priceStars: Math.max(0, Math.min(100_000, Math.floor(Number(body.priceCoins ?? body.priceStars) || 0))),
        isEnding: fieldUpdates.isEnding,
        choicePoint: fieldUpdates.choicePoint,
        audioRef,
        videoRef,
        audioDurationSec: typeof body.audioDurationSec === 'number' ? body.audioDurationSec : null,
        videoDurationSec: typeof body.videoDurationSec === 'number' ? body.videoDurationSec : null,
        expectedAudioRevision: expectedAudioRevRes.value,
        expectedVideoRevision: expectedVideoRevRes.value,
        expectedAudioPath:
          typeof body.expectedAudioPath === 'string' ? body.expectedAudioPath : null,
        expectedVideoPath:
          typeof body.expectedVideoPath === 'string' ? body.expectedVideoPath : null,
        updateAudioSlot: fieldUpdates.updateAudioSlot,
        updateVideoSlot: fieldUpdates.updateVideoSlot,
        updateChoicePoint: fieldUpdates.updateChoicePoint,
        updateIsEnding: fieldUpdates.updateIsEnding,
        updateTitleHi: fieldUpdates.updateTitleHi,
        updateDescription: fieldUpdates.updateDescription,
        updateDescriptionHi: fieldUpdates.updateDescriptionHi,
        updateDurationSec: fieldUpdates.updateDurationSec,
        updatePriceStars: fieldUpdates.updatePriceStars,
        updateEpisodeNumber: fieldUpdates.updateEpisodeNumber,
      });

      if (!saveRes.ok) {
        return jsonResp({ ok: false, code: saveRes.code, error: saveRes.error }, saveRes.status, cors);
      }

      return jsonResp({ ok: true, ...saveRes.data }, 200, cors);
    }

    // 17. POST /api/storage/reconcile-media (Admin ONLY — safe idempotent association repair)
    if (action === 'reconcile-media') {
      if (request.method !== 'POST') {
        return jsonResp({ code: 'method_not_allowed', error: 'Use POST /api/storage/reconcile-media.' }, 405, cors);
      }
      if (!supa) return jsonResp({ code: 'server_not_configured', error: 'Supabase not configured.' }, 503, cors);
      const authRes = await verifyBearerUser(request, supa);
      if (authRes.error) return jsonResp({ code: authRes.error.code, error: authRes.error.message }, authRes.error.status, cors);
      if (!authRes.user?.isAdmin) {
        return jsonResp({ code: 'forbidden', error: 'Admin access required.' }, 403, cors);
      }
      const res = await reconcileStorageAssociationsRpc(supa);
      if (!res.ok) return jsonResp({ ok: false, code: res.code, error: res.error }, res.status, cors);
      return jsonResp({ ok: true, ...res.data }, 200, cors);
    }

    // 18. POST /api/storage/manual-reconcile-media (Admin ONLY — explicit manual episode link without auto-activation)
    if (action === 'manual-reconcile-media') {
      if (request.method !== 'POST') {
        return jsonResp({ code: 'method_not_allowed', error: 'Use POST /api/storage/manual-reconcile-media.' }, 405, cors);
      }
      if (!supa) return jsonResp({ code: 'server_not_configured', error: 'Supabase not configured.' }, 503, cors);
      const authRes = await verifyBearerUser(request, supa);
      if (authRes.error) return jsonResp({ code: authRes.error.code, error: authRes.error.message }, authRes.error.status, cors);
      if (!authRes.user?.isAdmin) {
        return jsonResp({ code: 'forbidden', error: 'Admin access required.' }, 403, cors);
      }
      const body = await readJsonBody(request);
      const storageObjectId = typeof body.storageObjectId === 'string' ? body.storageObjectId.trim() : '';
      const episodeId = typeof body.episodeId === 'string' ? body.episodeId.trim() : '';
      const slot = body.slot === 'audio' || body.slot === 'video' ? body.slot : null;
      if (!isValidUuid(storageObjectId) || !isValidId(episodeId) || !slot) {
        return jsonResp(
          { code: 'invalid_request', error: 'Valid storageObjectId UUID, episodeId, and slot (audio/video) are required.' },
          400,
          cors
        );
      }
      const recRes = await manuallyReconcileStorageObjectRpc(supa, {
        storageObjectId,
        episodeId,
        slot,
        actorUid: authRes.user.uid,
        actorEmail: authRes.user.email ?? '',
        actorIsAdmin: true,
      });
      if (!recRes.ok) {
        return jsonResp({ ok: false, code: recRes.code, error: recRes.error }, recRes.status, cors);
      }
      return jsonResp({ ok: true, ...recRes.data }, 200, cors);
    }

    // 19. POST /api/storage/record-object-duration (Persist verified media duration metadata)
    if (action === 'record-object-duration') {
      if (request.method !== 'POST') {
        return jsonResp({ code: 'method_not_allowed', error: 'Use POST /api/storage/record-object-duration.' }, 405, cors);
      }
      if (!supa) return jsonResp({ code: 'server_not_configured', error: 'Supabase not configured.' }, 503, cors);
      const authRes = await verifyBearerUser(request, supa);
      if (authRes.error) return jsonResp({ code: authRes.error.code, error: authRes.error.message }, authRes.error.status, cors);
      if (!authRes.user || !authRes.user.isCreator) {
        return jsonResp({ code: 'forbidden', error: 'Creator or Admin access required.' }, 403, cors);
      }
      const body = await readJsonBody(request);
      const storageObjectId = typeof body.storageObjectId === 'string' ? body.storageObjectId.trim() : '';
      if (!isValidUuid(storageObjectId)) {
        return jsonResp(
          { code: 'invalid_request', error: 'Valid storageObjectId UUID is required.' },
          400,
          cors
        );
      }

      // Strict numeric validation: reject strings, booleans, arrays, objects, null, NaN, Infinity, <=0, >86400.
      if (
        typeof body.durationSec !== 'number' ||
        !Number.isFinite(body.durationSec) ||
        body.durationSec <= 0 ||
        body.durationSec > 86400
      ) {
        return jsonResp(
          { code: 'invalid_request', error: 'durationSec must be a finite number between 1 and 86400.' },
          400,
          cors
        );
      }
      const durationSec = Math.round(body.durationSec);
      if (durationSec < 1 || durationSec > 86400) {
        return jsonResp(
          { code: 'invalid_request', error: 'durationSec must round to an integer between 1 and 86400.' },
          400,
          cors
        );
      }

      // Strict boolean validation for force (reject strings like "false", numbers, null, objects, arrays).
      let force = false;
      if (body.force !== undefined) {
        if (typeof body.force !== 'boolean') {
          return jsonResp(
            { code: 'invalid_request', error: 'force must be a boolean when provided.' },
            400,
            cors
          );
        }
        force = body.force;
      }
      if (force && !authRes.user.isAdmin) {
        return jsonResp(
          { code: 'force_admin_only', error: 'Only administrators can overwrite an existing verified duration.' },
          403,
          cors
        );
      }

      // Distinguish explicit expectedEpisodeId: null from omitted precondition.
      const expectedEpisodeIdSet =
        Object.prototype.hasOwnProperty.call(body, 'expectedEpisodeId') &&
        body.expectedEpisodeId !== undefined;
      let expectedEpisodeId: string | null = null;
      if (expectedEpisodeIdSet) {
        if (body.expectedEpisodeId === null) {
          expectedEpisodeId = null;
        } else if (typeof body.expectedEpisodeId === 'string') {
          const trimmed = body.expectedEpisodeId.trim();
          if (trimmed && !isValidId(trimmed)) {
            return jsonResp({ code: 'invalid_request', error: 'Invalid expectedEpisodeId.' }, 400, cors);
          }
          expectedEpisodeId = trimmed || null;
        } else {
          return jsonResp({ code: 'invalid_request', error: 'expectedEpisodeId must be a string or null.' }, 400, cors);
        }
      }

      let expectedObjectPath: string | null = null;
      if (body.expectedObjectPath !== undefined && body.expectedObjectPath !== null) {
        if (typeof body.expectedObjectPath !== 'string') {
          return jsonResp({ code: 'invalid_request', error: 'expectedObjectPath must be a string.' }, 400, cors);
        }
        const trimmed = body.expectedObjectPath.trim();
        if (trimmed && !isValidRelativeObjectPath(trimmed)) {
          return jsonResp({ code: 'invalid_request', error: 'Invalid expectedObjectPath.' }, 400, cors);
        }
        expectedObjectPath = trimmed || null;
      }

      let expectedStatus: string | null = null;
      if (body.expectedStatus !== undefined && body.expectedStatus !== null) {
        if (typeof body.expectedStatus !== 'string') {
          return jsonResp({ code: 'invalid_request', error: 'expectedStatus must be a string.' }, 400, cors);
        }
        const trimmed = body.expectedStatus.trim().toLowerCase();
        if (trimmed && trimmed !== 'active' && trimmed !== 'superseded' && trimmed !== 'staged') {
          return jsonResp({ code: 'invalid_request', error: 'Invalid expectedStatus.' }, 400, cors);
        }
        expectedStatus = trimmed || null;
      }

      let expectedCategory: string | null = null;
      if (body.expectedCategory !== undefined && body.expectedCategory !== null) {
        if (typeof body.expectedCategory !== 'string') {
          return jsonResp({ code: 'invalid_request', error: 'expectedCategory must be a string.' }, 400, cors);
        }
        const trimmed = body.expectedCategory.trim().toLowerCase();
        if (trimmed && trimmed !== 'audio' && trimmed !== 'video') {
          return jsonResp({ code: 'invalid_request', error: 'Invalid expectedCategory.' }, 400, cors);
        }
        expectedCategory = trimmed || null;
      }

      let expectedStoryId: string | null = null;
      if (body.expectedStoryId !== undefined && body.expectedStoryId !== null) {
        if (typeof body.expectedStoryId !== 'string') {
          return jsonResp({ code: 'invalid_request', error: 'expectedStoryId must be a string.' }, 400, cors);
        }
        const trimmed = body.expectedStoryId.trim();
        if (trimmed && !isValidId(trimmed)) {
          return jsonResp({ code: 'invalid_request', error: 'Invalid expectedStoryId.' }, 400, cors);
        }
        expectedStoryId = trimmed || null;
      }

      let expectedSlotRevision: number | null = null;
      if (body.expectedSlotRevision !== undefined && body.expectedSlotRevision !== null) {
        const revCheck = parseStrictNonNegativeRevision(body.expectedSlotRevision, 'expectedSlotRevision');
        if (!revCheck.valid) {
          return jsonResp({ code: revCheck.code, error: revCheck.error }, 400, cors);
        }
        expectedSlotRevision = revCheck.value ?? null;
      }

      const durRes = await updateStorageObjectDurationRpc(supa, {
        storageObjectId,
        durationSec,
        actorUid: authRes.user.uid,
        actorEmail: authRes.user.email ?? '',
        actorIsAdmin: authRes.user.isAdmin,
        force,
        expectedEpisodeId,
        expectedEpisodeIdSet,
        expectedObjectPath,
        expectedStatus,
        expectedCategory,
        expectedStoryId,
        expectedSlotRevision,
      });
      if (!durRes.ok) {
        return jsonResp({ ok: false, code: durRes.code, error: durRes.error }, durRes.status, cors);
      }
      return jsonResp({ ok: true, ...durRes.data }, 200, cors);
    }

    // 20. GET /api/storage/metadata-health (Admin ONLY — historical duration recovery scan)
    if (action === 'metadata-health') {
      if (request.method !== 'GET') {
        return jsonResp({ code: 'method_not_allowed', error: 'Use GET /api/storage/metadata-health.' }, 405, cors);
      }
      if (!supa) return jsonResp({ code: 'server_not_configured', error: 'Supabase not configured.' }, 503, cors);
      const authRes = await verifyBearerUser(request, supa);
      if (authRes.error) return jsonResp({ code: authRes.error.code, error: authRes.error.message }, authRes.error.status, cors);
      if (!authRes.user?.isAdmin) return jsonResp({ code: 'forbidden', error: 'Admin access required.' }, 403, cors);

      const reqUrl = new URL(request.url);
      const rawStatus = (reqUrl.searchParams.get('status') || 'all').trim().toLowerCase();
      const status =
        rawStatus === 'active' || rawStatus === 'superseded' || rawStatus === 'staged'
          ? rawStatus
          : 'all';
      const rawCategory = (reqUrl.searchParams.get('category') || 'all').trim().toLowerCase();
      const category = rawCategory === 'audio' || rawCategory === 'video' ? rawCategory : 'all';
      const page = Math.max(1, Number.parseInt(reqUrl.searchParams.get('page') || '1', 10) || 1);
      const pageSize = Math.min(
        100,
        Math.max(1, Number.parseInt(reqUrl.searchParams.get('pageSize') || '25', 10) || 25)
      );

      const [summaryRes, pageRes] = await Promise.all([
        getMediaMetadataHealthSummaryRpc(supa),
        listMediaMissingDurationPageRpc(supa, { status, category, page, pageSize }),
      ]);

      if (
        (!summaryRes.ok && summaryRes.code === 'migration_missing') ||
        (!pageRes.ok && pageRes.code === 'migration_missing')
      ) {
        return jsonResp(
          {
            ok: true,
            migrationAvailable: false,
            summary: null,
            items: [],
            pagination: { page, pageSize, totalItems: 0, totalPages: 1 },
            message: 'Phase 3.7 media metadata health database functions are not installed yet.',
          },
          200,
          cors
        );
      }

      if (!summaryRes.ok) {
        return jsonResp({ ok: false, code: summaryRes.code, error: summaryRes.error }, summaryRes.status, cors);
      }
      if (!pageRes.ok) {
        return jsonResp({ ok: false, code: pageRes.code, error: pageRes.error }, pageRes.status, cors);
      }

      return jsonResp(
        {
          ok: true,
          migrationAvailable: true,
          summary: summaryRes.summary,
          items: Array.isArray(pageRes.data.items) ? pageRes.data.items : [],
          pagination: pageRes.data.pagination ?? { page, pageSize, totalItems: 0, totalPages: 1 },
        },
        200,
        cors
      );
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
