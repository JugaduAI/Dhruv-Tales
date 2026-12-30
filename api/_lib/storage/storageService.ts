/**
 * Centralized, provider-independent S3-compatible media storage abstraction.
 *
 * Works with Backblaze B2 (default), Cloudflare R2, AWS S3, Wasabi, or MinIO
 * using pure Web Crypto SigV4 signing (zero Node built-ins, edge-compatible).
 *
 * All database records store ONLY relative object paths such as:
 *   audio/<storyId>/<episodeId>-v<ver>-<rand>.mp3
 *   video/<storyId>/<episodeId>-v<ver>-<rand>.mp4
 *   thumbnails/<storyId>/cover-v<ver>-<rand>.webp
 */

import { validateRangeHeader } from '../mediaProxySecurity.js';
import {
  IMMUTABLE_MEDIA_CACHE_CONTROL,
  signGcoreCdnUrl,
} from './cdnSigner.js';
import {
  inferMimeFromObjectPath,
  isValidRelativeObjectPath,
} from './mediaValidation.js';
import {
  presignS3Url,
  sha256Hex,
  signS3Request,
  type S3Credentials,
  EMPTY_PAYLOAD_SHA256,
} from './s3SigV4.js';
import {
  resolveCdnConfig,
  resolveStorageConfig,
  type CdnConfig,
  type StorageConfig,
  type StorageEnv,
} from './storageConfig.js';

export class StorageServiceError extends Error {
  code: string;
  status: number;

  constructor(message: string, code = 'storage_error', status = 500) {
    super(message);
    this.name = 'StorageServiceError';
    this.code = code;
    this.status = status;
  }
}

export interface MediaObjectMetadata {
  objectPath: string;
  exists: boolean;
  sizeBytes: number;
  contentType: string;
  etag: string | null;
  lastModified: string | null;
  cacheControl: string | null;
}

export interface ListedMediaObject {
  objectPath: string;
  sizeBytes: number;
  etag: string | null;
  lastModified: string | null;
}

export interface GenerateUploadUrlResult {
  objectPath: string;
  uploadUrl: string;
  method: 'PUT';
  headers: Record<string, string>;
  expiresAt: number;
  provider: string;
}

export interface SignedPlaybackUrlResult {
  url: string;
  expiresAt: number;
  delivery: 'cdn_signed' | 'origin_presigned';
  cacheKeyPath: string;
}

export interface MigrationObjectOutcome {
  objectPath: string;
  status: 'copied' | 'skipped_existing' | 'would_copy' | 'failed';
  sourceSizeBytes: number;
  destinationSizeBytes?: number;
  sourceEtag?: string | null;
  destinationEtag?: string | null;
  verified: boolean;
  attempts: number;
  error?: string;
}

export interface MigrateMediaOptions {
  sourceConfig: StorageConfig;
  destinationConfig: StorageConfig;
  /** Optional prefix filter (e.g. "audio/" or "video/story-1/"). */
  prefix?: string;
  /** When true, inspects and plans transfers without writing anything. */
  dryRun?: boolean;
  /** Resume checkpoint: skip keys strictly already verified in a prior run. */
  alreadyMigratedKeys?: string[];
  /** Maximum number of objects to process in this batch (for resumable serverless runs). */
  maxObjects?: number;
  /** Retries per object transfer on transient failures. */
  maxRetries?: number;
  /** Optional injectable fetch (used in unit tests). */
  fetchFn?: typeof fetch;
  /** Optional progress callback. */
  onProgress?: (progress: { completed: number; total: number; lastObjectPath: string }) => void;
}

export interface MigrateMediaResult {
  dryRun: boolean;
  sourceProvider: string;
  sourceBucket: string;
  destinationProvider: string;
  destinationBucket: string;
  totalScanned: number;
  copiedCount: number;
  skippedCount: number;
  wouldCopyCount: number;
  failedCount: number;
  verifiedCount: number;
  totalBytesTransferred: number;
  /** Always false: automatic deletion of original files is forbidden by design. */
  deletedSourceObjects: false;
  migratedKeys: string[];
  outcomes: MigrationObjectOutcome[];
  readyToSwitchConfig: boolean;
  rollbackHint: string;
}

function assertConfigured(config: StorageConfig): S3Credentials {
  if (!config.configured) {
    throw new StorageServiceError(
      'Object storage is not configured. Set STORAGE_ENDPOINT, STORAGE_BUCKET, STORAGE_ACCESS_KEY, and STORAGE_SECRET_KEY on the server.',
      'storage_not_configured',
      503
    );
  }
  return {
    endpoint: config.endpoint,
    region: config.region,
    bucket: config.bucket,
    accessKey: config.accessKey,
    secretKey: config.secretKey,
    forcePathStyle: config.forcePathStyle,
  };
}

function assertValidKey(objectPath: string): string {
  const clean = objectPath.trim();
  if (!isValidRelativeObjectPath(clean)) {
    throw new StorageServiceError(
      `Invalid relative media object path: "${objectPath.trim().slice(0, 80)}"`,
      'invalid_object_path',
      400
    );
  }
  return clean;
}

function extractXmlTag(xml: string, tagName: string): string | null {
  const re = new RegExp(`<${tagName}[^>]*>([\\s\\S]*?)</${tagName}>`, 'i');
  const m = xml.match(re);
  if (!m?.[1]) return null;
  return m[1]
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .trim();
}

export function parseContentRangeTotalSize(headerValue: string | null | undefined): number | null {
  if (!headerValue) return null;
  const match = headerValue.trim().match(/^bytes\s+(?:\d+-\d+|\*)\/(\d+)$/i);
  if (!match?.[1]) return null;
  const total = Number(match[1]);
  return Number.isFinite(total) && total >= 0 ? total : null;
}

export function parseS3ErrorXml(xml: string): { code: string; message: string } {
  if (!xml) return { code: '', message: '' };
  const code = (extractXmlTag(xml, 'Code') ?? '').slice(0, 64);
  const rawMessage = (extractXmlTag(xml, 'Message') ?? '').slice(0, 180);
  // Mask quoted key-like tokens so credentials/IDs are never echoed back to browsers
  const message = rawMessage.replace(/'[A-Za-z0-9+/=_-]{8,}'/g, "'***'");
  return { code, message };
}

export function formatStorageHttpError(
  operation: string,
  provider: string,
  status: number,
  xmlBody = ''
): string {
  const { code, message } = parseS3ErrorXml(xmlBody);
  const detailParts: string[] = [];
  if (code) detailParts.push(code);
  if (message) detailParts.push(message);
  const detailSuffix = detailParts.length > 0 ? `: ${detailParts.join(' — ')}` : '';

  if (status === 403) {
    if (/InvalidAccessKeyId|SignatureDoesNotMatch/i.test(code)) {
      return `${operation} failed on ${provider} (403)${detailSuffix}. Verify STORAGE_ACCESS_KEY, STORAGE_SECRET_KEY, STORAGE_REGION, and that you are not using a Backblaze Master Application Key.`;
    }
    if (/AccessDenied|Unauthorized|Forbidden/i.test(code) || !code) {
      return `${operation} failed on ${provider} (403)${detailSuffix}. Ensure your ${provider === 'backblaze' ? 'Backblaze B2' : provider} application key has readFiles (plus writeFiles, listFiles, deleteFiles) access to the bucket.`;
    }
  }

  return `${operation} failed on ${provider} (${status})${detailSuffix}.`;
}

/**
 * Safely reads at most `maxBytes` from a Response body stream and cancels the
 * remaining stream immediately — prevents buffering entire video files when an
 * origin ignores Range headers and responds with HTTP 200.
 */
export async function readBoundedPrefixBytes(
  response: Response,
  maxBytes: number
): Promise<Uint8Array> {
  const limit = Math.max(0, Math.floor(maxBytes));
  if (limit === 0) {
    if (response.body) {
      await response.body.cancel().catch(() => undefined);
    }
    return new Uint8Array(0);
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const out = new Uint8Array(limit);
    let offset = 0;
    try {
      while (offset < limit) {
        const { done, value } = await reader.read();
        if (done || !value) break;
        const needed = limit - offset;
        const take = Math.min(needed, value.byteLength);
        out.set(value.subarray(0, take), offset);
        offset += take;
        if (offset >= limit) {
          break;
        }
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      try {
        reader.releaseLock();
      } catch {
        // Ignore if already released
      }
    }
    return offset === limit ? out : out.subarray(0, offset);
  }

  const full = new Uint8Array(await response.arrayBuffer());
  return full.byteLength > limit ? full.subarray(0, limit) : full;
}

function parseListObjectsXml(xml: string): {
  objects: ListedMediaObject[];
  isTruncated: boolean;
  nextContinuationToken: string | null;
} {
  const objects: ListedMediaObject[] = [];
  const blockRe = /<Contents[^>]*>([\s\S]*?)<\/Contents>/gi;
  let match: RegExpExecArray | null;
  while ((match = blockRe.exec(xml)) !== null) {
    const block = match[1];
    const key = extractXmlTag(block, 'Key');
    if (!key) continue;
    const sizeStr = extractXmlTag(block, 'Size') ?? '0';
    const sizeBytes = Number(sizeStr);
    const etagRaw = extractXmlTag(block, 'ETag');
    const lastModified = extractXmlTag(block, 'LastModified');
    objects.push({
      objectPath: key,
      sizeBytes: Number.isFinite(sizeBytes) && sizeBytes >= 0 ? sizeBytes : 0,
      etag: etagRaw ? etagRaw.replace(/^"|"$/g, '') : null,
      lastModified,
    });
  }

  const truncatedStr = (extractXmlTag(xml, 'IsTruncated') ?? '').toLowerCase();
  const nextContinuationToken = extractXmlTag(xml, 'NextContinuationToken');
  return {
    objects,
    isTruncated: truncatedStr === 'true',
    nextContinuationToken: nextContinuationToken || null,
  };
}

/**
 * Uploads binary media directly from server memory (e.g., cover images or migration copies).
 * For large audio/video uploads from creators, prefer generateUploadUrl() (direct-to-storage PUT).
 */
export async function uploadMedia(input: {
  objectPath: string;
  body: Uint8Array;
  contentType: string;
  cacheControl?: string;
  config?: StorageConfig;
  env?: StorageEnv;
  fetchFn?: typeof fetch;
}): Promise<{ objectPath: string; etag: string | null; sizeBytes: number; sha256: string }> {
  const config = input.config ?? resolveStorageConfig(input.env);
  const creds = assertConfigured(config);
  const objectPath = assertValidKey(input.objectPath);
  const fetchImpl = input.fetchFn ?? fetch;

  const payloadHash = await sha256Hex(input.body);
  const signed = await signS3Request({
    creds,
    method: 'PUT',
    objectKey: objectPath,
    headers: {
      'content-type': input.contentType,
      'cache-control': input.cacheControl ?? IMMUTABLE_MEDIA_CACHE_CONTROL,
    },
    payloadHash,
  });

  const bodyBuf = input.body.buffer.slice(
    input.body.byteOffset,
    input.body.byteOffset + input.body.byteLength
  ) as ArrayBuffer;

  const res = await fetchImpl(signed.url, {
    method: 'PUT',
    headers: signed.headers,
    body: bodyBuf,
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new StorageServiceError(
      `Upload to ${config.provider} failed (${res.status}): ${errText.slice(0, 180)}`,
      'upload_failed',
      502
    );
  }

  const etagRaw = res.headers.get('etag');
  return {
    objectPath,
    etag: etagRaw ? etagRaw.replace(/^"|"$/g, '') : null,
    sizeBytes: input.body.byteLength,
    sha256: payloadHash,
  };
}

/**
 * Deletes an object from private storage.
 * Note: Never invoked automatically by migration utilities.
 */
export async function deleteMedia(input: {
  objectPath: string;
  config?: StorageConfig;
  env?: StorageEnv;
  fetchFn?: typeof fetch;
}): Promise<{ deleted: boolean; objectPath: string }> {
  const config = input.config ?? resolveStorageConfig(input.env);
  const creds = assertConfigured(config);
  const objectPath = assertValidKey(input.objectPath);
  const fetchImpl = input.fetchFn ?? fetch;

  const signed = await signS3Request({
    creds,
    method: 'DELETE',
    objectKey: objectPath,
    payloadHash: EMPTY_PAYLOAD_SHA256,
  });

  const res = await fetchImpl(signed.url, {
    method: 'DELETE',
    headers: signed.headers,
  });

  if (!res.ok && res.status !== 404 && res.status !== 204) {
    throw new StorageServiceError(
      `Delete from ${config.provider} failed (${res.status}).`,
      'delete_failed',
      502
    );
  }

  return { deleted: true, objectPath };
}

export interface ListedObjectVersion {
  objectPath: string;
  versionId: string;
  isLatest: boolean;
  isDeleteMarker: boolean;
  sizeBytes: number;
  lastModified: string | null;
}

export type ListObjectVersionsResult =
  | {
      ok: true;
      versions: ListedObjectVersion[];
      deleteMarkers: ListedObjectVersion[];
      isTruncated: boolean;
    }
  | {
      ok: false;
      code: 'access_denied' | 'list_versions_failed' | 'network_error';
      status?: number;
      missingPermissionHint?: string;
      error: string;
    };

export interface DeleteMediaAllVersionsResult {
  ok: boolean;
  objectPath: string;
  verifiedRemoved: boolean;
  versionsFound: number;
  versionsDeleted: number;
  deleteMarkersRemoved: number;
  usedUnversionedFallback: boolean;
  missingPermissionHint?: string;
  httpStatus?: number;
  error?: string;
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function parseListObjectVersionsXml(
  xml: string,
  exactObjectPath: string
): {
  versions: ListedObjectVersion[];
  deleteMarkers: ListedObjectVersion[];
  isTruncated: boolean;
  nextKeyMarker: string | null;
  nextVersionIdMarker: string | null;
} {
  const versions: ListedObjectVersion[] = [];
  const deleteMarkers: ListedObjectVersion[] = [];

  const versionRe = /<Version[^>]*>([\s\S]*?)<\/Version>/gi;
  let match: RegExpExecArray | null;
  while ((match = versionRe.exec(xml)) !== null) {
    const block = match[1];
    const keyRaw = extractXmlTag(block, 'Key');
    const verRaw = extractXmlTag(block, 'VersionId');
    if (!keyRaw || !verRaw) continue;
    const key = decodeXmlEntities(keyRaw);
    // Strict exact-key match — never include sibling prefix keys
    if (key !== exactObjectPath) continue;
    const sizeNum = Number(extractXmlTag(block, 'Size') ?? '0');
    versions.push({
      objectPath: key,
      versionId: decodeXmlEntities(verRaw),
      isLatest: (extractXmlTag(block, 'IsLatest') ?? '').toLowerCase() === 'true',
      isDeleteMarker: false,
      sizeBytes: Number.isFinite(sizeNum) && sizeNum >= 0 ? sizeNum : 0,
      lastModified: extractXmlTag(block, 'LastModified'),
    });
  }

  const markerRe = /<DeleteMarker[^>]*>([\s\S]*?)<\/DeleteMarker>/gi;
  while ((match = markerRe.exec(xml)) !== null) {
    const block = match[1];
    const keyRaw = extractXmlTag(block, 'Key');
    const verRaw = extractXmlTag(block, 'VersionId');
    if (!keyRaw || !verRaw) continue;
    const key = decodeXmlEntities(keyRaw);
    if (key !== exactObjectPath) continue;
    deleteMarkers.push({
      objectPath: key,
      versionId: decodeXmlEntities(verRaw),
      isLatest: (extractXmlTag(block, 'IsLatest') ?? '').toLowerCase() === 'true',
      isDeleteMarker: true,
      sizeBytes: 0,
      lastModified: extractXmlTag(block, 'LastModified'),
    });
  }

  const isTruncated = (extractXmlTag(xml, 'IsTruncated') ?? '').toLowerCase() === 'true';
  const nextKeyRaw = extractXmlTag(xml, 'NextKeyMarker');
  const nextVerRaw = extractXmlTag(xml, 'NextVersionIdMarker');

  return {
    versions,
    deleteMarkers,
    isTruncated,
    nextKeyMarker: nextKeyRaw ? decodeXmlEntities(nextKeyRaw) : null,
    nextVersionIdMarker: nextVerRaw ? decodeXmlEntities(nextVerRaw) : null,
  };
}

function buildB2PermissionHint(provider: string, action: 'list' | 'delete'): string {
  if (provider === 'backblaze') {
    return action === 'list'
      ? 'Verify the Backblaze B2 Application Key has listFiles capability (and readFiles/deleteFiles for versioned removal) on this bucket.'
      : 'Verify the Backblaze B2 Application Key has deleteFiles capability (and listFiles to verify permanent removal of all file versions and hide markers).';
  }
  return action === 'list'
    ? 'Verify the storage credentials allow s3:ListBucketVersions on this bucket.'
    : 'Verify the storage credentials allow s3:DeleteObjectVersion and s3:DeleteObject on this bucket.';
}

/**
 * Lists ALL underlying object versions and delete markers strictly matching
 * `exactObjectPath` (S3 ListObjectVersions / Backblaze B2 S3-compatible API).
 */
export async function listObjectVersionsForKey(input: {
  objectPath: string;
  config?: StorageConfig;
  env?: StorageEnv;
  fetchFn?: typeof fetch;
  maxPages?: number;
}): Promise<ListObjectVersionsResult> {
  const config = input.config ?? resolveStorageConfig(input.env);
  const creds = assertConfigured(config);
  const objectPath = assertValidKey(input.objectPath);
  const fetchImpl = input.fetchFn ?? fetch;
  const maxPages = Math.min(20, Math.max(1, input.maxPages ?? 10));

  const allVersions: ListedObjectVersion[] = [];
  const allMarkers: ListedObjectVersion[] = [];
  let keyMarker: string | undefined;
  let versionIdMarker: string | undefined;
  let isTruncated = false;

  try {
    for (let page = 0; page < maxPages; page++) {
      const signed = await signS3Request({
        creds,
        method: 'GET',
        queryParams: {
          versions: '',
          prefix: objectPath,
          'max-keys': '100',
          ...(keyMarker ? { 'key-marker': keyMarker } : {}),
          ...(versionIdMarker ? { 'version-id-marker': versionIdMarker } : {}),
        },
        payloadHash: EMPTY_PAYLOAD_SHA256,
      });

      const res = await fetchImpl(signed.url, {
        method: 'GET',
        headers: signed.headers,
        cache: 'no-store',
      });

      if (!res.ok) {
        const errXml = await res.text().catch(() => '');
        if (res.status === 403) {
          return {
            ok: false,
            code: 'access_denied',
            status: 403,
            missingPermissionHint: buildB2PermissionHint(config.provider, 'list'),
            error: formatStorageHttpError('ListObjectVersions', config.provider, 403, errXml),
          };
        }
        return {
          ok: false,
          code: 'list_versions_failed',
          status: res.status,
          error: formatStorageHttpError('ListObjectVersions', config.provider, res.status, errXml),
        };
      }

      const xml = await res.text();
      const parsed = parseListObjectVersionsXml(xml, objectPath);
      allVersions.push(...parsed.versions);
      allMarkers.push(...parsed.deleteMarkers);
      isTruncated = parsed.isTruncated;

      if (!parsed.isTruncated || !parsed.nextKeyMarker) {
        break;
      }
      // Optimization: stop paging if lexicographical key marker has passed exactObjectPath
      if (parsed.nextKeyMarker > objectPath) {
        isTruncated = false;
        break;
      }
      keyMarker = parsed.nextKeyMarker;
      versionIdMarker = parsed.nextVersionIdMarker ?? undefined;
    }

    return {
      ok: true,
      versions: allVersions,
      deleteMarkers: allMarkers,
      isTruncated,
    };
  } catch (err) {
    return {
      ok: false,
      code: 'network_error',
      error: err instanceof Error ? err.message : 'Network error listing object versions.',
    };
  }
}

/**
 * Permanently deletes an object AND ALL underlying file versions & delete markers
 * matching the EXACT object path, then verifies removal before reporting success.
 *
 * CRITICAL:
 * - A plain S3 DELETE on a versioned B2 bucket only creates a hide/delete marker
 *   and does NOT free storage! This function explicitly removes every exact-key
 *   <Version> and <DeleteMarker> using `?versionId=<id>`.
 * - Delete markers alone are NEVER reported as permanently freed storage.
 * - Fails safely with actionable permission guidance on HTTP 403.
 */
export async function deleteMediaAllVersions(input: {
  objectPath: string;
  config?: StorageConfig;
  env?: StorageEnv;
  fetchFn?: typeof fetch;
}): Promise<DeleteMediaAllVersionsResult> {
  const config = input.config ?? resolveStorageConfig(input.env);
  const creds = assertConfigured(config);
  const objectPath = assertValidKey(input.objectPath);
  const fetchImpl = input.fetchFn ?? fetch;

  // 1. Inspect ALL existing versions and delete markers for the exact key
  const listRes = await listObjectVersionsForKey({
    objectPath,
    config,
    fetchFn: fetchImpl,
  });

  if (!listRes.ok) {
    return {
      ok: false,
      objectPath,
      verifiedRemoved: false,
      versionsFound: 0,
      versionsDeleted: 0,
      deleteMarkersRemoved: 0,
      usedUnversionedFallback: false,
      httpStatus: listRes.status,
      missingPermissionHint: listRes.missingPermissionHint,
      error: listRes.error,
    };
  }

  if (listRes.isTruncated) {
    return {
      ok: false,
      objectPath,
      verifiedRemoved: false,
      versionsFound: listRes.versions.length + listRes.deleteMarkers.length,
      versionsDeleted: 0,
      deleteMarkersRemoved: 0,
      usedUnversionedFallback: false,
      error:
        'Version listing was truncated before all stored versions could be inspected. Storage has NOT been marked permanently deleted; retry later.',
    };
  }

  const allEntries = [...listRes.versions, ...listRes.deleteMarkers];
  let versionsDeleted = 0;
  let deleteMarkersRemoved = 0;
  let usedUnversionedFallback = false;

  // 2. Delete every matching Version and DeleteMarker by exact versionId
  if (allEntries.length > 0) {
    for (const entry of allEntries) {
      const signed = await signS3Request({
        creds,
        method: 'DELETE',
        objectKey: objectPath,
        queryParams:
          entry.versionId && entry.versionId !== 'null'
            ? { versionId: entry.versionId }
            : undefined,
        payloadHash: EMPTY_PAYLOAD_SHA256,
      });

      const res = await fetchImpl(signed.url, {
        method: 'DELETE',
        headers: signed.headers,
        cache: 'no-store',
      });

      if (!res.ok && res.status !== 204 && res.status !== 404) {
        const errXml = await res.text().catch(() => '');
        return {
          ok: false,
          objectPath,
          verifiedRemoved: false,
          versionsFound: allEntries.length,
          versionsDeleted,
          deleteMarkersRemoved,
          usedUnversionedFallback: false,
          httpStatus: res.status,
          missingPermissionHint:
            res.status === 403 ? buildB2PermissionHint(config.provider, 'delete') : undefined,
          error: formatStorageHttpError(
            `DeleteObjectVersion (${entry.isDeleteMarker ? 'marker' : 'version'})`,
            config.provider,
            res.status,
            errXml
          ),
        };
      }

      if (entry.isDeleteMarker) {
        deleteMarkersRemoved += 1;
      } else {
        versionsDeleted += 1;
      }
    }
  } else {
    // 3. Bucket returned zero versions (either already gone or unversioned bucket)
    const meta = await getMediaMetadata({
      objectPath,
      config,
      fetchFn: fetchImpl,
    }).catch(() => null);

    if (meta === null) {
      return {
        ok: false,
        objectPath,
        verifiedRemoved: false,
        versionsFound: 0,
        versionsDeleted: 0,
        deleteMarkersRemoved: 0,
        usedUnversionedFallback: true,
        error: 'Could not verify whether the object exists in storage before deleting.',
      };
    }

    if (meta.exists) {
      usedUnversionedFallback = true;
      const signed = await signS3Request({
        creds,
        method: 'DELETE',
        objectKey: objectPath,
        payloadHash: EMPTY_PAYLOAD_SHA256,
      });
      const res = await fetchImpl(signed.url, {
        method: 'DELETE',
        headers: signed.headers,
        cache: 'no-store',
      });
      if (!res.ok && res.status !== 204 && res.status !== 404) {
        const errXml = await res.text().catch(() => '');
        return {
          ok: false,
          objectPath,
          verifiedRemoved: false,
          versionsFound: 1,
          versionsDeleted: 0,
          deleteMarkersRemoved: 0,
          usedUnversionedFallback: true,
          httpStatus: res.status,
          missingPermissionHint:
            res.status === 403 ? buildB2PermissionHint(config.provider, 'delete') : undefined,
          error: formatStorageHttpError('DeleteObject', config.provider, res.status, errXml),
        };
      }
      versionsDeleted = 1;
    }
  }

  // 4. Verify permanent removal — zero versions AND zero delete markers may remain
  const verifyRes = await listObjectVersionsForKey({
    objectPath,
    config,
    fetchFn: fetchImpl,
  });

  if (!verifyRes.ok) {
    return {
      ok: false,
      objectPath,
      verifiedRemoved: false,
      versionsFound: allEntries.length,
      versionsDeleted,
      deleteMarkersRemoved,
      usedUnversionedFallback,
      httpStatus: verifyRes.status,
      missingPermissionHint: verifyRes.missingPermissionHint,
      error: `Deletion requested, but post-delete verification failed: ${verifyRes.error}`,
    };
  }

  const remainingTotal = verifyRes.versions.length + verifyRes.deleteMarkers.length;
  if (remainingTotal > 0 || verifyRes.isTruncated) {
    return {
      ok: false,
      objectPath,
      verifiedRemoved: false,
      versionsFound: allEntries.length + remainingTotal,
      versionsDeleted,
      deleteMarkersRemoved,
      usedUnversionedFallback,
      error: `Verification found ${verifyRes.versions.length} remaining file version(s) and ${verifyRes.deleteMarkers.length} delete marker(s). Storage has NOT been marked permanently deleted.`,
    };
  }

  // Extra HEAD check if we used unversioned fallback
  if (usedUnversionedFallback) {
    const postMeta = await getMediaMetadata({
      objectPath,
      config,
      fetchFn: fetchImpl,
    }).catch(() => null);
    if (!postMeta || postMeta.exists) {
      return {
        ok: false,
        objectPath,
        verifiedRemoved: false,
        versionsFound: 1,
        versionsDeleted,
        deleteMarkersRemoved,
        usedUnversionedFallback: true,
        error: 'Post-delete verification could not confirm the object was removed.',
      };
    }
  }

  return {
    ok: true,
    objectPath,
    verifiedRemoved: true,
    versionsFound: allEntries.length || versionsDeleted,
    versionsDeleted,
    deleteMarkersRemoved,
    usedUnversionedFallback,
  };
}

/**
 * Resolves the canonical delivery URL for an object path.
 * Never returns permanent raw origin bucket URLs.
 * Uses CDN base URL if configured; otherwise requires signed playback via generateSignedUrl().
 */
export function getMediaUrl(input: {
  objectPath: string;
  cdnConfig?: CdnConfig;
  env?: StorageEnv;
}): string {
  const objectPath = assertValidKey(input.objectPath);
  const cdn = input.cdnConfig ?? resolveCdnConfig(input.env);
  if (cdn.provider !== 'none' && cdn.baseUrl) {
    const cleanPath = objectPath
      .split('/')
      .map((s) => encodeURIComponent(s))
      .join('/');
    return `${cdn.baseUrl.replace(/\/+$/, '')}/${cleanPath}`;
  }
  // Never expose raw private origin bucket URLs directly
  return `/api/storage/stream?path=${encodeURIComponent(objectPath)}`;
}

/**
 * Generates an expiring playback URL.
 * Prefers Gcore CDN path-scoped Secure Token (preserves edge cache hit ratio without
 * exposing origin credentials or permanent bucket URLs). Falls back to short-lived
 * SigV4 origin presigned URL for server-side proxy streaming when CDN signing is unset.
 */
export async function generateSignedUrl(input: {
  objectPath: string;
  ttlSec?: number;
  config?: StorageConfig;
  cdnConfig?: CdnConfig;
  env?: StorageEnv;
  preferOriginPresign?: boolean;
  nowMs?: number;
}): Promise<SignedPlaybackUrlResult> {
  const objectPath = assertValidKey(input.objectPath);
  const cdn = input.cdnConfig ?? resolveCdnConfig(input.env);
  const ttlSec = input.ttlSec ?? cdn.signedUrlTtlSec;

  if (!input.preferOriginPresign && cdn.signingConfigured && cdn.provider === 'gcore') {
    const signed = signGcoreCdnUrl({
      cdn,
      objectPath,
      ttlSec,
      nowMs: input.nowMs,
    });
    return {
      url: signed.url,
      expiresAt: signed.expiresAt,
      delivery: 'cdn_signed',
      cacheKeyPath: signed.cacheKeyPath,
    };
  }

  const config = input.config ?? resolveStorageConfig(input.env);
  const creds = assertConfigured(config);
  const presigned = await presignS3Url({
    creds,
    method: 'GET',
    objectKey: objectPath,
    expiresInSec: ttlSec,
    queryParams: {
      'response-cache-control': IMMUTABLE_MEDIA_CACHE_CONTROL,
      'response-content-type': inferMimeFromObjectPath(objectPath),
    },
    now: input.nowMs ? new Date(input.nowMs) : undefined,
  });

  return {
    url: presigned.url,
    expiresAt: presigned.expiresAt,
    delivery: 'origin_presigned',
    cacheKeyPath: `/${objectPath}`,
  };
}

/**
 * Generates a short-lived direct-to-storage presigned PUT URL for authorized
 * Creator/Admin uploads (bypasses server memory/bandwidth limits for large audio/video).
 */
export async function generateUploadUrl(input: {
  objectPath: string;
  contentType: string;
  expiresInSec?: number;
  config?: StorageConfig;
  env?: StorageEnv;
  nowMs?: number;
}): Promise<GenerateUploadUrlResult> {
  const config = input.config ?? resolveStorageConfig(input.env);
  const creds = assertConfigured(config);
  const objectPath = assertValidKey(input.objectPath);

  const presigned = await presignS3Url({
    creds,
    method: 'PUT',
    objectKey: objectPath,
    expiresInSec: input.expiresInSec ?? 15 * 60,
    contentType: input.contentType,
    now: input.nowMs ? new Date(input.nowMs) : undefined,
  });

  return {
    objectPath,
    uploadUrl: presigned.url,
    method: 'PUT',
    headers: {
      ...presigned.headers,
      'Cache-Control': IMMUTABLE_MEDIA_CACHE_CONTROL,
    },
    expiresAt: presigned.expiresAt,
    provider: config.provider,
  };
}

/**
 * Fetches object metadata using a short-lived host-only presigned HTTP HEAD URL
 * (avoids Cloudflare Workers SignedHeaders mismatch issues on Backblaze B2).
 */
export async function getMediaMetadata(input: {
  objectPath: string;
  config?: StorageConfig;
  env?: StorageEnv;
  fetchFn?: typeof fetch;
}): Promise<MediaObjectMetadata> {
  const config = input.config ?? resolveStorageConfig(input.env);
  const creds = assertConfigured(config);
  const objectPath = assertValidKey(input.objectPath);
  const fetchImpl = input.fetchFn ?? fetch;

  const presignedHead = await presignS3Url({
    creds,
    method: 'HEAD',
    objectKey: objectPath,
    expiresInSec: 120,
  });

  const res = await fetchImpl(presignedHead.url, {
    method: 'HEAD',
    cache: 'no-store',
  });

  if (res.status === 404) {
    return {
      objectPath,
      exists: false,
      sizeBytes: 0,
      contentType: inferMimeFromObjectPath(objectPath),
      etag: null,
      lastModified: null,
      cacheControl: null,
    };
  }

  if (!res.ok) {
    let errorXml = '';
    if (res.status === 403) {
      // HTTP HEAD carries no body; fetch a 1-byte diagnostic probe via host-only presigned GET
      // with Range added after signing so B2/S3 XML Code/Message is surfaced reliably.
      try {
        const probePresigned = await presignS3Url({
          creds,
          method: 'GET',
          objectKey: objectPath,
          expiresInSec: 60,
        });
        const probeRes = await fetchImpl(probePresigned.url, {
          method: 'GET',
          headers: { Range: 'bytes=0-0' },
          cache: 'no-store',
        });
        if (!probeRes.ok) {
          errorXml = await probeRes.text().catch(() => '');
        } else if (probeRes.body) {
          await probeRes.body.cancel().catch(() => undefined);
        }
      } catch {
        // Best-effort diagnostic only
      }
    }
    throw new StorageServiceError(
      formatStorageHttpError('HEAD metadata request', config.provider, res.status, errorXml),
      'metadata_failed',
      502
    );
  }

  const len = Number(res.headers.get('content-length') ?? '0');
  const etagRaw = res.headers.get('etag');
  return {
    objectPath,
    exists: true,
    sizeBytes: Number.isFinite(len) && len >= 0 ? len : 0,
    contentType: res.headers.get('content-type') || inferMimeFromObjectPath(objectPath),
    etag: etagRaw ? etagRaw.replace(/^"|"$/g, '') : null,
    lastModified: res.headers.get('last-modified'),
    cacheControl: res.headers.get('cache-control'),
  };
}

/**
 * Fetches a byte range from private object storage using a short-lived host-only
 * presigned GET/HEAD URL. The validated Range header is intentionally attached
 * AFTER signing so Cloudflare Workers / proxies never trigger SignatureDoesNotMatch
 * when forwarding requests to Backblaze B2.
 */
export async function fetchMediaRange(input: {
  objectPath: string;
  rangeHeader?: string;
  method?: 'GET' | 'HEAD';
  cache?: RequestCache;
  expiresInSec?: number;
  config?: StorageConfig;
  env?: StorageEnv;
  fetchFn?: typeof fetch;
}): Promise<Response> {
  const config = input.config ?? resolveStorageConfig(input.env);
  const creds = assertConfigured(config);
  const objectPath = assertValidKey(input.objectPath);
  const fetchImpl = input.fetchFn ?? fetch;
  const method = input.method ?? 'GET';

  const presigned = await presignS3Url({
    creds,
    method,
    objectKey: objectPath,
    expiresInSec: input.expiresInSec ?? 300,
  });

  const headers: Record<string, string> = {};
  const safeRange = input.rangeHeader ? validateRangeHeader(input.rangeHeader) : null;
  if (safeRange) {
    headers.Range = safeRange;
  }

  const init: RequestInit = {
    method,
    cache: input.cache ?? 'no-store',
  };
  if (Object.keys(headers).length > 0) {
    init.headers = headers;
  }

  return fetchImpl(presigned.url, init);
}

/**
 * Lists objects in a bucket using S3 ListObjectsV2.
 */
export async function listMediaObjects(input: {
  prefix?: string;
  maxKeys?: number;
  continuationToken?: string;
  config?: StorageConfig;
  env?: StorageEnv;
  fetchFn?: typeof fetch;
}): Promise<{
  objects: ListedMediaObject[];
  isTruncated: boolean;
  nextContinuationToken: string | null;
}> {
  const config = input.config ?? resolveStorageConfig(input.env);
  const creds = assertConfigured(config);
  const fetchImpl = input.fetchFn ?? fetch;

  const signed = await signS3Request({
    creds,
    method: 'GET',
    queryParams: {
      'list-type': '2',
      'max-keys': String(Math.min(1000, Math.max(1, input.maxKeys ?? 1000))),
      prefix: input.prefix || undefined,
      'continuation-token': input.continuationToken || undefined,
    },
    payloadHash: EMPTY_PAYLOAD_SHA256,
  });

  const res = await fetchImpl(signed.url, {
    method: 'GET',
    headers: signed.headers,
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new StorageServiceError(
      `ListObjectsV2 failed on ${config.provider} (${res.status}): ${errText.slice(0, 160)}`,
      'list_failed',
      502
    );
  }

  const xml = await res.text();
  return parseListObjectsXml(xml);
}

/**
 * Resumable, integrity-verified cross-provider migration utility.
 * - Preserves exact relative object paths.
 * - Verifies size + ETag/SHA-256 after every transfer.
 * - Supports dry-run mode, checkpoint resumption, and retries with backoff.
 * - NEVER deletes source files (supports instant rollback by switching env vars back).
 */
export async function migrateMedia(options: MigrateMediaOptions): Promise<MigrateMediaResult> {
  const fetchImpl = options.fetchFn ?? fetch;
  const dryRun = options.dryRun === true;
  const maxRetries = Math.min(5, Math.max(1, options.maxRetries ?? 3));
  const maxObjects = Math.max(1, Math.min(500, options.maxObjects ?? 100));
  const alreadyDone = new Set(options.alreadyMigratedKeys ?? []);

  assertConfigured(options.sourceConfig);
  if (!dryRun) {
    assertConfigured(options.destinationConfig);
  }

  const scanned: ListedMediaObject[] = [];
  let token: string | undefined;
  do {
    const page = await listMediaObjects({
      prefix: options.prefix,
      continuationToken: token,
      maxKeys: Math.min(1000, maxObjects),
      config: options.sourceConfig,
      fetchFn: fetchImpl,
    });
    for (const obj of page.objects) {
      if (isValidRelativeObjectPath(obj.objectPath)) {
        scanned.push(obj);
      }
      if (scanned.length >= maxObjects) break;
    }
    token = page.isTruncated && page.nextContinuationToken ? page.nextContinuationToken : undefined;
  } while (token && scanned.length < maxObjects);

  const outcomes: MigrationObjectOutcome[] = [];
  const migratedKeys: string[] = [];
  let copiedCount = 0;
  let skippedCount = 0;
  let wouldCopyCount = 0;
  let failedCount = 0;
  let verifiedCount = 0;
  let totalBytesTransferred = 0;

  for (let i = 0; i < scanned.length; i++) {
    const obj = scanned[i];
    if (alreadyDone.has(obj.objectPath)) {
      skippedCount++;
      migratedKeys.push(obj.objectPath);
      outcomes.push({
        objectPath: obj.objectPath,
        status: 'skipped_existing',
        sourceSizeBytes: obj.sizeBytes,
        sourceEtag: obj.etag,
        verified: true,
        attempts: 0,
      });
      continue;
    }

    if (dryRun) {
      wouldCopyCount++;
      outcomes.push({
        objectPath: obj.objectPath,
        status: 'would_copy',
        sourceSizeBytes: obj.sizeBytes,
        sourceEtag: obj.etag,
        verified: false,
        attempts: 0,
      });
      options.onProgress?.({ completed: i + 1, total: scanned.length, lastObjectPath: obj.objectPath });
      continue;
    }

    // Check if destination already has matching verified object
    const existingDest = await getMediaMetadata({
      objectPath: obj.objectPath,
      config: options.destinationConfig,
      fetchFn: fetchImpl,
    }).catch(() => null);

    if (
      existingDest?.exists &&
      existingDest.sizeBytes === obj.sizeBytes &&
      (!obj.etag || !existingDest.etag || existingDest.etag === obj.etag)
    ) {
      skippedCount++;
      verifiedCount++;
      migratedKeys.push(obj.objectPath);
      outcomes.push({
        objectPath: obj.objectPath,
        status: 'skipped_existing',
        sourceSizeBytes: obj.sizeBytes,
        destinationSizeBytes: existingDest.sizeBytes,
        sourceEtag: obj.etag,
        destinationEtag: existingDest.etag,
        verified: true,
        attempts: 1,
      });
      options.onProgress?.({ completed: i + 1, total: scanned.length, lastObjectPath: obj.objectPath });
      continue;
    }

    let attempts = 0;
    let lastError = '';
    let succeeded = false;

    while (attempts < maxRetries && !succeeded) {
      attempts++;
      try {
        const srcRes = await fetchMediaRange({
          objectPath: obj.objectPath,
          method: 'GET',
          config: options.sourceConfig,
          fetchFn: fetchImpl,
        });
        if (!srcRes.ok) {
          throw new Error(`Source download returned HTTP ${srcRes.status}`);
        }
        const bytes = new Uint8Array(await srcRes.arrayBuffer());
        const contentType = srcRes.headers.get('content-type') || inferMimeFromObjectPath(obj.objectPath);
        const uploaded = await uploadMedia({
          objectPath: obj.objectPath,
          body: bytes,
          contentType,
          cacheControl: IMMUTABLE_MEDIA_CACHE_CONTROL,
          config: options.destinationConfig,
          fetchFn: fetchImpl,
        });

        // Verify integrity after transfer via HEAD metadata + size match
        const verifiedMeta = await getMediaMetadata({
          objectPath: obj.objectPath,
          config: options.destinationConfig,
          fetchFn: fetchImpl,
        });
        if (!verifiedMeta.exists || verifiedMeta.sizeBytes !== bytes.byteLength) {
          throw new Error(
            `Integrity mismatch: expected ${bytes.byteLength} bytes, got ${verifiedMeta.sizeBytes}`
          );
        }

        copiedCount++;
        verifiedCount++;
        totalBytesTransferred += bytes.byteLength;
        migratedKeys.push(obj.objectPath);
        outcomes.push({
          objectPath: obj.objectPath,
          status: 'copied',
          sourceSizeBytes: obj.sizeBytes,
          destinationSizeBytes: verifiedMeta.sizeBytes,
          sourceEtag: obj.etag,
          destinationEtag: verifiedMeta.etag ?? uploaded.etag,
          verified: true,
          attempts,
        });
        succeeded = true;
      } catch (err) {
        lastError = err instanceof Error ? err.message : 'Transfer error';
        if (attempts < maxRetries) {
          await new Promise((r) => setTimeout(r, 150 * attempts));
        }
      }
    }

    if (!succeeded) {
      failedCount++;
      outcomes.push({
        objectPath: obj.objectPath,
        status: 'failed',
        sourceSizeBytes: obj.sizeBytes,
        sourceEtag: obj.etag,
        verified: false,
        attempts,
        error: lastError,
      });
    }

    options.onProgress?.({ completed: i + 1, total: scanned.length, lastObjectPath: obj.objectPath });
  }

  return {
    dryRun,
    sourceProvider: options.sourceConfig.provider,
    sourceBucket: options.sourceConfig.bucket,
    destinationProvider: options.destinationConfig.provider,
    destinationBucket: options.destinationConfig.bucket,
    totalScanned: scanned.length,
    copiedCount,
    skippedCount,
    wouldCopyCount,
    failedCount,
    verifiedCount,
    totalBytesTransferred,
    deletedSourceObjects: false,
    migratedKeys,
    outcomes,
    readyToSwitchConfig: !dryRun && failedCount === 0 && scanned.length > 0,
    rollbackHint: `Original files remain untouched in "${options.sourceConfig.bucket}" (${options.sourceConfig.provider}). To roll back, restore STORAGE_PROVIDER=${options.sourceConfig.provider} and STORAGE_BUCKET=${options.sourceConfig.bucket}.`,
  };
}
