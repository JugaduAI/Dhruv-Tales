import { fetchApiJson } from '../api/apiClient';
import { runWithReadRetry } from './durationProbe';
import type { MediaRef } from '../../types';

export type StorageUploadCategory = 'audio' | 'video' | 'thumbnail';
export type StorageUploadPurpose = 'episode' | 'trailer' | 'demo' | 'cover';

const ALLOWED_AUDIO_EXT = new Set(['mp3', 'aac', 'm4a']);
const ALLOWED_VIDEO_EXT = new Set(['mp4', 'webm']);
const ALLOWED_THUMB_EXT = new Set(['webp', 'jpg', 'jpeg', 'png']);

const MAX_AUDIO_BYTES = 250 * 1024 * 1024;
const MAX_VIDEO_BYTES = 1024 * 1024 * 1024;
const MAX_THUMB_BYTES = 10 * 1024 * 1024;

export interface UploadProgressEvent {
  loadedBytes: number;
  totalBytes: number;
  percent: number;
  stage: 'requesting_url' | 'uploading' | 'verifying' | 'done';
}

export interface DirectStorageUploadResult {
  objectPath: string;
  mediaRef: MediaRef;
  sizeBytes: number;
  mimeType: string;
  assetId?: string;
  detectedFormat?: string;
  durationSec?: number;
  originalFileName?: string;
  status?: string;
  staged?: boolean;
  ownerUid?: string | null;
  uploadedByUid?: string | null;
}

/**
 * Probes the real duration of a local audio/video file in the browser using
 * an off-screen media element. Fails softly (returns null) in non-DOM tests
 * or if the browser cannot parse metadata within timeoutMs.
 */
export function probeLocalMediaDurationSec(
  file: File,
  category: StorageUploadCategory,
  timeoutMs = 5000
): Promise<number | null> {
  if (category !== 'audio' && category !== 'video') {
    return Promise.resolve(null);
  }
  if (
    typeof document === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let settled = false;
    const objectUrl = URL.createObjectURL(file);
    const el = document.createElement(category === 'video' ? 'video' : 'audio');
    el.preload = 'metadata';

    const finish = (val: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      el.onloadedmetadata = null;
      el.onerror = null;
      try {
        el.src = '';
        el.load();
      } catch {
        // ignore cleanup errors
      }
      try {
        URL.revokeObjectURL(objectUrl);
      } catch {
        // ignore revoke errors
      }
      resolve(val);
    };

    const timer = setTimeout(() => finish(null), timeoutMs);
    el.onloadedmetadata = () => {
      const d = el.duration;
      if (typeof d === 'number' && Number.isFinite(d) && d > 0) {
        finish(Math.max(1, Math.min(86400, Math.round(d))));
      } else {
        finish(null);
      }
    };
    el.onerror = () => finish(null);
    el.src = objectUrl;
  });
}

export interface StorageConfigSummary {
  storageProvider: string;
  storageConfigured: boolean;
  storageEndpointHost: string;
  storageRegion: string;
  storageBucket: string | null;
  forcePathStyle: boolean;
  cdnProvider: string;
  cdnConfigured: boolean;
  cdnSigningConfigured: boolean;
  cdnHost: string;
  originShieldEnabled: boolean;
  originShieldLocation: string;
  signedUrlTtlSec: number;
  deliveryMode: 'cdn_signed_url' | 'authenticated_proxy_stream' | 'unconfigured';
}

export interface StorageUsageMetric {
  key: string;
  label: string;
  used: number;
  limit: number;
  remaining: number;
  percentUsed: number;
  level: 'ok' | 'warning_70' | 'warning_85' | 'critical_95';
  source: 'measured' | 'estimated' | 'unavailable';
  unit: 'bytes' | 'count';
}

export interface AdminStorageLimits {
  storageLimitBytes: number;
  dailyOriginBandwidthLimitBytes: number;
  monthlyCdnBandwidthLimitBytes: number;
  dailyClassBLimit: number;
  dailyClassCLimit: number;
  monthlyCdnRequestsLimit: number;
  enforceHardLimits: boolean;
  hardStopPercent: number;
}

export interface AdminStorageUsageResponse {
  ok: boolean;
  config: StorageConfigSummary;
  limits: AdminStorageLimits;
  usage: {
    metrics: StorageUsageMetric[];
    warnings: Array<{
      key: string;
      label: string;
      level: 'warning_70' | 'warning_85' | 'critical_95';
      percentUsed: number;
      message: string;
    }>;
    cacheHitRatioPercent: number | null;
    originTrafficBytes: number;
    cdnTrafficBytes: number;
    estimatedRemainingDaysAtCurrentRate: number | null;
    hardLimitBlocked: {
      uploadsBlocked: boolean;
      originEgressBlocked: boolean;
      reasons: string[];
    };
  };
  hasDatabaseTelemetry: boolean;
  telemetryStatus?: {
    limitsOk: boolean;
    usageOk: boolean;
    migrationsOk: boolean;
    supersededOk: boolean;
  };
  recentMigrations: Array<Record<string, unknown>>;
  supersededObjects?: Array<{
    objectPath: string;
    storyId: string;
    episodeId: string | null;
    category: string;
    mimeType: string;
    sizeBytes: number;
    version: number;
    status: string;
    createdAt: string;
    updatedAt: string;
  }>;
  freePlanNotes: string[];
}

export function validateClientMediaFile(
  file: File,
  category: StorageUploadCategory
): { ok: true; ext: string } | { ok: false; error: string } {
  const dotIdx = file.name.lastIndexOf('.');
  const ext = dotIdx >= 0 ? file.name.slice(dotIdx + 1).trim().toLowerCase() : '';

  if (category === 'audio') {
    if (!ALLOWED_AUDIO_EXT.has(ext)) {
      return { ok: false, error: 'Audio uploads support MP3, AAC, and M4A files only.' };
    }
    if (file.size <= 0 || file.size > MAX_AUDIO_BYTES) {
      return { ok: false, error: 'Audio file must be between 1 byte and 250 MB.' };
    }
    return { ok: true, ext };
  }

  if (category === 'video') {
    if (!ALLOWED_VIDEO_EXT.has(ext)) {
      return { ok: false, error: 'Video uploads support MP4 and WebM files only.' };
    }
    if (file.size <= 0 || file.size > MAX_VIDEO_BYTES) {
      return { ok: false, error: 'Video file must be between 1 byte and 1 GB.' };
    }
    return { ok: true, ext };
  }

  if (!ALLOWED_THUMB_EXT.has(ext)) {
    return { ok: false, error: 'Thumbnails support WebP, JPG, and PNG files only.' };
  }
  if (file.size <= 0 || file.size > MAX_THUMB_BYTES) {
    return { ok: false, error: 'Thumbnail must be between 1 byte and 10 MB.' };
  }
  return { ok: true, ext };
}

function putFileWithProgress(
  uploadUrl: string,
  file: File,
  headers: Record<string, string>,
  onProgress?: (loaded: number, total: number) => void
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', uploadUrl, true);
    for (const [k, v] of Object.entries(headers)) {
      xhr.setRequestHeader(k, v);
    }
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && onProgress) {
        onProgress(ev.loaded, ev.total);
      }
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve();
      } else {
        reject(new Error(`Direct storage upload failed (HTTP ${xhr.status}). Check bucket CORS settings.`));
      }
    };
    xhr.onerror = () => {
      reject(new Error('Network error during upload. Please check your connection and try again.'));
    };
    xhr.onabort = () => {
      reject(new Error('Upload was cancelled.'));
    };
    xhr.send(file);
  });
}

const PENDING_CONFIRM_TTL_MS = 30 * 60 * 1000;
const pendingConfirmUploads = new Map<
  string,
  { objectPath: string; allocationToken?: string; expiresAt: number }
>();

function buildPendingUploadKey(input: {
  file: File;
  storyId: string;
  episodeId?: string;
  category: StorageUploadCategory;
  purpose: StorageUploadPurpose;
}): string {
  return [
    input.storyId,
    input.episodeId ?? '',
    input.category,
    input.purpose,
    input.file.name,
    input.file.size,
    input.file.lastModified,
  ].join(':');
}

function getPendingUploadEntry(
  key: string
): { objectPath: string; allocationToken?: string } | null {
  const entry = pendingConfirmUploads.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    pendingConfirmUploads.delete(key);
    return null;
  }
  return { objectPath: entry.objectPath, allocationToken: entry.allocationToken };
}

/**
 * Direct browser-to-storage upload using temporary SigV4 presigned PUT URLs.
 * Includes validation, real byte progress, automatic retries, duplicate-upload
 * prevention (retrying confirmation with the original objectPath), and
 * server-side magic-byte content verification.
 */
export async function uploadMediaDirectToStorage(input: {
  file: File;
  storyId: string;
  episodeId?: string;
  episodeNumber?: number;
  category: StorageUploadCategory;
  purpose?: StorageUploadPurpose;
  stageOnly?: boolean;
  maxRetries?: number;
  onProgress?: (ev: UploadProgressEvent) => void;
}): Promise<DirectStorageUploadResult> {
  const validation = validateClientMediaFile(input.file, input.category);
  if (!validation.ok) {
    throw new Error(validation.error);
  }

  const purpose = input.purpose ?? 'episode';
  const durationPromise = probeLocalMediaDurationSec(input.file, input.category).catch(() => null);
  const pendingKey = buildPendingUploadKey({
    file: input.file,
    storyId: input.storyId,
    episodeId: input.episodeId,
    category: input.category,
    purpose,
  });

  // If this exact file already completed direct PUT and only confirmation failed,
  // reuse the original authorized objectPath and allocationToken to prevent duplicate uploads.
  const pendingEntry = getPendingUploadEntry(pendingKey);
  let objectPath = pendingEntry?.objectPath ?? null;
  let allocationToken = pendingEntry?.allocationToken;

  if (!objectPath) {
    input.onProgress?.({
      loadedBytes: 0,
      totalBytes: input.file.size,
      percent: 2,
      stage: 'requesting_url',
    });

    const grantRes = await fetchApiJson<{
      ok?: boolean;
      objectPath?: string;
      uploadUrl?: string;
      headers?: Record<string, string>;
      contentType?: string;
      allocationToken?: string;
      assetId?: string;
      error?: string;
    }>('/api/storage/upload-url', {
      method: 'POST',
      body: JSON.stringify({
        storyId: input.storyId,
        episodeId: input.episodeId,
        episodeNumber: input.episodeNumber,
        fileName: input.file.name,
        contentType: input.file.type || undefined,
        sizeBytes: input.file.size,
        category: input.category,
        purpose,
      }),
    });

    if (!grantRes.ok || !grantRes.data?.uploadUrl || !grantRes.data?.objectPath) {
      throw new Error(grantRes.error || grantRes.data?.error || 'Could not obtain upload URL.');
    }

    const { uploadUrl, headers = {} } = grantRes.data;
    const allocatedPath = grantRes.data.objectPath;
    const allocatedToken = grantRes.data.allocationToken;
    const maxRetries = Math.min(3, Math.max(1, input.maxRetries ?? 3));
    let lastErr: Error | null = null;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        await putFileWithProgress(uploadUrl, input.file, headers, (loaded, total) => {
          const pct = total > 0 ? Math.min(95, Math.max(5, Math.round((loaded / total) * 90) + 5)) : 50;
          input.onProgress?.({
            loadedBytes: loaded,
            totalBytes: total,
            percent: pct,
            stage: 'uploading',
          });
        });
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error('Upload failed.');
        if (attempt < maxRetries) {
          await new Promise((r) => setTimeout(r, 800 * attempt));
        }
      }
    }

    if (lastErr) {
      throw lastErr;
    }

    objectPath = allocatedPath;
    allocationToken = allocatedToken;
    pendingConfirmUploads.set(pendingKey, {
      objectPath: allocatedPath,
      allocationToken: allocatedToken,
      expiresAt: Date.now() + PENDING_CONFIRM_TTL_MS,
    });
  }

  input.onProgress?.({
    loadedBytes: input.file.size,
    totalBytes: input.file.size,
    percent: 96,
    stage: 'verifying',
  });

  const probedDurationSec = await durationPromise;

  const confirmRes = await fetchApiJson<{
    ok?: boolean;
    mediaRef?: MediaRef;
    objectPath?: string;
    sizeBytes?: number;
    mimeType?: string;
    assetId?: string;
    detectedFormat?: string;
    status?: string;
    staged?: boolean;
    ownerUid?: string | null;
    uploadedByUid?: string | null;
    code?: string;
    error?: string;
  }>('/api/storage/confirm-upload', {
    method: 'POST',
    body: JSON.stringify({
      objectPath,
      storyId: input.storyId,
      episodeId: input.episodeId,
      ...(input.stageOnly ? { stageOnly: true } : {}),
      ...(allocationToken ? { allocationToken } : {}),
      ...(probedDurationSec ? { durationSec: probedDurationSec } : {}),
      ...(input.file.name ? { originalFileName: input.file.name } : {}),
    }),
  });

  if (!confirmRes.ok || !confirmRes.data?.mediaRef || !confirmRes.data?.objectPath) {
    // Clear the cached upload path if missing, invalid, or superseded by a newer committed upload.
    // Keep it on transient/verification failures so Retry re-verifies without re-uploading bytes.
    const errCode = confirmRes.code || confirmRes.data?.code || '';
    if (
      confirmRes.status === 404 ||
      confirmRes.status === 409 ||
      errCode === 'upload_missing' ||
      errCode === 'invalid_media_content' ||
      errCode === 'stale_upload_superseded' ||
      errCode === 'invalid_allocation_token'
    ) {
      pendingConfirmUploads.delete(pendingKey);
    }
    throw new Error(
      confirmRes.error || confirmRes.data?.error || 'Uploaded media failed content verification.'
    );
  }

  pendingConfirmUploads.delete(pendingKey);

  input.onProgress?.({
    loadedBytes: input.file.size,
    totalBytes: input.file.size,
    percent: 100,
    stage: 'done',
  });

  return {
    objectPath: confirmRes.data.objectPath,
    mediaRef: confirmRes.data.mediaRef,
    sizeBytes: confirmRes.data.sizeBytes ?? input.file.size,
    mimeType: confirmRes.data.mimeType ?? input.file.type,
    ...(confirmRes.data.assetId ? { assetId: confirmRes.data.assetId } : {}),
    detectedFormat: confirmRes.data.detectedFormat,
    ...(probedDurationSec ? { durationSec: probedDurationSec } : {}),
    ...(input.file.name ? { originalFileName: input.file.name } : {}),
    ...(confirmRes.data.status ? { status: confirmRes.data.status } : {}),
    ...(confirmRes.data.staged !== undefined ? { staged: Boolean(confirmRes.data.staged) } : {}),
    ...(confirmRes.data.ownerUid !== undefined ? { ownerUid: confirmRes.data.ownerUid } : {}),
    ...(confirmRes.data.uploadedByUid !== undefined
      ? { uploadedByUid: confirmRes.data.uploadedByUid }
      : {}),
  };
}

export class StorageApiError extends Error {
  status: number;
  code: string;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = 'StorageApiError';
    this.status = status;
    this.code = code;
  }
}

export function isStaleMediaConflictError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof StorageApiError) {
    return err.status === 409 || err.code === 'stale_media_revision';
  }
  const msg = err instanceof Error ? err.message : String(err);
  const code = typeof (err as { code?: unknown }).code === 'string' ? (err as { code: string }).code : '';
  return (
    code === 'stale_media_revision' ||
    msg.toLowerCase().includes('updated in another session') ||
    msg.toLowerCase().includes('stale_media_revision')
  );
}

export interface CommitEpisodeMediaResult {
  ok: boolean;
  skippedPreMigration?: boolean;
  data?: Record<string, unknown>;
}

/**
 * Atomically links newly uploaded (NULL episode_id) files and/or activates staged
 * replacement uploads when an episode is explicitly saved.
 */
export async function commitEpisodeMediaSelection(input: {
  storyId: string;
  episodeId: string;
  audioObjectPath?: string | null;
  videoObjectPath?: string | null;
  audioStorageObjectId?: string | null;
  videoStorageObjectId?: string | null;
  audioDurationSec?: number | null;
  videoDurationSec?: number | null;
  episodeDurationSec?: number | null;
  expectedAudioRevision?: number | null;
  expectedVideoRevision?: number | null;
  expectedAudioPath?: string | null;
  expectedVideoPath?: string | null;
}): Promise<CommitEpisodeMediaResult> {
  const audioPath = input.audioObjectPath?.trim() || null;
  const videoPath = input.videoObjectPath?.trim() || null;
  const audioObjId = input.audioStorageObjectId?.trim() || null;
  const videoObjId = input.videoStorageObjectId?.trim() || null;
  if (
    !(audioPath && audioPath.startsWith('Dhruv-Tales/')) &&
    !(videoPath && videoPath.startsWith('Dhruv-Tales/')) &&
    !audioObjId &&
    !videoObjId
  ) {
    return { ok: true };
  }

  const res = await fetchApiJson<{
    ok?: boolean;
    code?: string;
    error?: string;
    data?: Record<string, unknown>;
  }>('/api/storage/commit-episode-media', {
    method: 'POST',
    body: JSON.stringify({
      storyId: input.storyId,
      episodeId: input.episodeId,
      audioObjectPath: audioPath && audioPath.startsWith('Dhruv-Tales/') ? audioPath : null,
      videoObjectPath: videoPath && videoPath.startsWith('Dhruv-Tales/') ? videoPath : null,
      ...(audioObjId ? { audioStorageObjectId: audioObjId } : {}),
      ...(videoObjId ? { videoStorageObjectId: videoObjId } : {}),
      ...(typeof input.audioDurationSec === 'number' && input.audioDurationSec > 0
        ? { audioDurationSec: Math.round(input.audioDurationSec) }
        : {}),
      ...(typeof input.videoDurationSec === 'number' && input.videoDurationSec > 0
        ? { videoDurationSec: Math.round(input.videoDurationSec) }
        : {}),
      ...(typeof input.episodeDurationSec === 'number' && input.episodeDurationSec > 0
        ? { episodeDurationSec: Math.round(input.episodeDurationSec) }
        : {}),
      ...(typeof input.expectedAudioRevision === 'number'
        ? { expectedAudioRevision: input.expectedAudioRevision }
        : {}),
      ...(typeof input.expectedVideoRevision === 'number'
        ? { expectedVideoRevision: input.expectedVideoRevision }
        : {}),
      ...(input.expectedAudioPath !== undefined ? { expectedAudioPath: input.expectedAudioPath } : {}),
      ...(input.expectedVideoPath !== undefined ? { expectedVideoPath: input.expectedVideoPath } : {}),
    }),
  });

  if (!res.ok) {
    const code = (res.code || res.data?.code || 'commit_failed').toLowerCase();
    if (code === 'migration_missing') {
      return { ok: true, skippedPreMigration: true };
    }
    throw new StorageApiError(
      res.error || res.data?.error || 'Episode saved, but committing media selection failed.',
      res.status || 500,
      code
    );
  }

  return { ok: true, data: res.data?.data ?? (res.data as Record<string, unknown> | undefined) };
}

export interface SaveEpisodeAtomicInput {
  mode: 'create' | 'update';
  storyId: string;
  episodeId: string;
  episodeNumber: number;
  title: string;
  titleHi: string;
  description?: string;
  descriptionHi?: string;
  durationSec: number;
  priceCoins: number;
  isEnding?: boolean;
  choicePoint?: Record<string, unknown> | null;
  clearChoicePoint?: boolean;
  audioRef?: MediaRef | null;
  videoMediaRef?: MediaRef | null;
  audioDurationSec?: number | null;
  videoDurationSec?: number | null;
  expectedAudioRevision?: number | null;
  expectedVideoRevision?: number | null;
  expectedAudioPath?: string | null;
  expectedVideoPath?: string | null;
  updateAudioSlot?: boolean;
  updateVideoSlot?: boolean;
  updateChoicePoint?: boolean;
  updateIsEnding?: boolean;
  updateTitleHi?: boolean;
  updateDescription?: boolean;
  updateDescriptionHi?: boolean;
  updateDurationSec?: boolean;
  updatePriceStars?: boolean;
  updateEpisodeNumber?: boolean;
}

export interface SaveEpisodeAtomicResult {
  ok: true;
  skippedPreMigration?: boolean;
  idempotent?: boolean;
  episodeId?: string;
  storyId?: string;
  audioMediaRevision?: number;
  videoMediaRevision?: number;
  audioDurationSec?: number | null;
  videoDurationSec?: number | null;
  durationSec?: number;
  audioRef?: MediaRef | null;
  videoMediaRef?: MediaRef | null;
  mediaRef?: MediaRef | null;
  episodeCount?: number;
  storyFormat?: string;
  mediaCommitted?: boolean;
}

/**
 * Single-transaction episode create/update + media commit + OCC validation.
 * Returns `skippedPreMigration: true` ONLY when the Phase 3.5 SQL function is absent.
 * Throws `StorageApiError` with HTTP 409 / `stale_media_revision` on stale concurrent saves.
 */
export async function saveEpisodeWithMediaAtomic(
  input: SaveEpisodeAtomicInput
): Promise<SaveEpisodeAtomicResult> {
  const res = await fetchApiJson<SaveEpisodeAtomicResult & { ok?: boolean; code?: string; error?: string }>(
    '/api/storage/save-episode-atomic',
    {
      method: 'POST',
      body: JSON.stringify(input),
    }
  );

  if (!res.ok) {
    const code = (res.code || res.data?.code || 'atomic_save_failed').toLowerCase();
    if (code === 'migration_missing' || (res.unreachable && res.status === 404)) {
      return { ok: true, skippedPreMigration: true };
    }
    throw new StorageApiError(
      res.error || res.data?.error || 'Unable to save episode safely. Please refresh and try again.',
      res.status || 500,
      code
    );
  }

  return {
    ...(res.data ?? {}),
    ok: true,
    mediaCommitted: res.data?.mediaCommitted ?? true,
  };
}

export async function getAdminStorageUsage(): Promise<AdminStorageUsageResponse> {
  return runWithReadRetry(
    async () => {
      const res = await fetchApiJson<AdminStorageUsageResponse>('/api/storage/admin-usage', {
        method: 'GET',
      });
      if (!res.ok || !res.data?.ok) {
        throw new StorageApiError(
          res.error || 'Unable to load storage & bandwidth metrics.',
          res.status || 503,
          res.code || 'usage_unavailable'
        );
      }
      return res.data;
    },
    { maxRetries: 2, baseDelayMs: 350 }
  );
}

export async function updateAdminStorageLimits(
  limits: Partial<AdminStorageLimits>
): Promise<AdminStorageLimits> {
  const res = await fetchApiJson<{ ok?: boolean; limits?: AdminStorageLimits; error?: string }>(
    '/api/storage/admin-settings',
    {
      method: 'POST',
      body: JSON.stringify(limits),
    }
  );
  if (!res.ok || !res.data?.limits) {
    throw new Error(res.error || res.data?.error || 'Failed to update storage limits.');
  }
  return res.data.limits;
}

export interface MigrationDestinationInput {
  provider: 'backblaze' | 'r2' | 's3' | 'minio' | 'custom';
  endpoint: string;
  region: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  forcePathStyle?: boolean;
}

export async function runAdminStorageMigration(input: {
  dryRun: boolean;
  prefix?: string;
  maxObjects?: number;
  alreadyMigratedKeys?: string[];
  destination: MigrationDestinationInput;
}): Promise<Record<string, unknown>> {
  const res = await fetchApiJson<{ ok?: boolean; result?: Record<string, unknown>; error?: string }>(
    '/api/storage/admin-migrate',
    {
      method: 'POST',
      body: JSON.stringify(input),
    }
  );
  if (!res.ok || !res.data?.result) {
    throw new Error(res.error || res.data?.error || 'Storage migration request failed.');
  }
  return res.data.result;
}

export async function deleteStorageObjectByPath(objectPath: string): Promise<void> {
  const res = await fetchApiJson<{ ok?: boolean; error?: string }>('/api/storage/delete', {
    method: 'POST',
    body: JSON.stringify({ objectPath }),
  });
  if (!res.ok || !res.data?.ok) {
    throw new Error(res.error || res.data?.error || 'Unable to delete file from storage.');
  }
}
