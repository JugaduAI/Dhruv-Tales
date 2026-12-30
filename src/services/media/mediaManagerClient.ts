import { fetchApiJson } from '../api/apiClient';
import { invalidateCatalogCaches } from '../cache/appCache';
import { invalidatePlaybackUrlCache } from './index';
import { runWithReadRetry } from './durationProbe';
import { StorageApiError } from './storageUploadClient';

export function formatStorageBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) {
    return 'Unknown size';
  }
  if (bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  const decimals = idx === 0 || val >= 100 ? 0 : val >= 10 ? 1 : 2;
  return `${val.toFixed(decimals)} ${units[idx]}`;
}

export function formatMediaDurationShort(seconds: number | null | undefined): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) {
    return '—';
  }
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export interface ManagedMediaItem {
  id: string;
  storyId: string;
  storyTitle: string;
  storyTitleHi: string;
  episodeId: string | null;
  episodeNumber: number | null;
  episodeTitle: string | null;
  episodeTitleHi: string | null;
  ownerUid: string | null;
  uploadedByUid?: string | null;
  ownerLabel: string;
  category: 'audio' | 'video' | 'thumbnail' | string;
  slotKind: 'episode' | 'trailer' | 'demo' | 'cover';
  mimeType: string;
  friendlyName: string;
  version: number;
  sizeBytes: number | null;
  durationSec: number | null;
  status:
    | 'active'
    | 'staged'
    | 'superseded'
    | 'pending_delete'
    | 'delete_failed'
    | 'deleted'
    | 'migrated'
    | string;
  statusLabel: string;
  isReferenced: boolean;
  needsReconciliation?: boolean;
  reconciliationNote?: string | null;
  canPreview: boolean;
  canRestore: boolean;
  canDelete: boolean;
  deletionError: string | null;
  deletionAttempts: number;
  createdAt: string;
  updatedAt: string;
  lastRestoredAt: string | null;
}

export interface ManagedEpisodeFolder {
  id: string;
  episodeNumber: number;
  title: string;
  titleHi: string;
  durationSec: number;
  audioDurationSec: number | null;
  videoDurationSec: number | null;
  audioCount: number;
  videoCount: number;
  archivedCount: number;
  totalBytes: number;
}

export interface ManagedStoryFolder {
  id: string;
  title: string;
  titleHi: string;
  ownerUid: string | null;
  ownerLabel: string;
  episodeCount: number;
  fileCount: number;
  archivedCount: number;
  totalBytes: number;
  episodes: ManagedEpisodeFolder[];
}

export interface MediaManagerResponse {
  ok: boolean;
  scope: 'creator' | 'platform';
  phase33ColumnsAvailable: boolean;
  stories: ManagedStoryFolder[];
  items: ManagedMediaItem[];
  pagination: {
    page: number;
    pageSize: number;
    totalItems: number;
    totalPages: number;
  };
  permanentRetentionNotice: string;
}

export interface StorageStoryUsage {
  storyId: string;
  storyTitle: string;
  ownerUid: string | null;
  activeBytes: number;
  archivedBytes: number;
  pendingDeletionBytes: number;
  totalBytes: number;
  fileCount: number;
  activeCount: number;
  archivedCount: number;
  missingSizeCount: number;
}

export interface StorageEpisodeUsage {
  storyId: string;
  episodeId: string;
  episodeNumber: number | null;
  episodeTitle: string;
  activeAudioBytes: number;
  activeVideoBytes: number;
  archivedAudioBytes: number;
  archivedVideoBytes: number;
  pendingDeletionBytes: number;
  totalBytes: number;
  fileCount: number;
  missingSizeCount: number;
}

export interface StorageCreatorUsage {
  ownerUid: string;
  ownerLabel: string;
  activeBytes: number;
  archivedBytes: number;
  pendingDeletionBytes: number;
  totalBytes: number;
  audioBytes: number;
  videoBytes: number;
  otherBytes: number;
  storyCount: number;
  fileCount: number;
  missingSizeCount: number;
}

/**
 * Actual measured creator storage usage (strictly NO quotas, limits, remaining, or percentages).
 */
export interface CreatorStorageUsageResponse {
  ok: boolean;
  phase33ColumnsAvailable: boolean;
  usage: {
    activeAudioBytes: number;
    activeVideoBytes: number;
    archivedAudioBytes: number;
    archivedVideoBytes: number;
    stagedBytes?: number;
    otherMediaBytes: number;
    totalUsedBytes: number;
    reclaimableArchivedBytes: number;
    pendingDeletionBytes: number;
    activeFileCount: number;
    archivedFileCount: number;
    stagedFileCount?: number;
    pendingDeletionCount: number;
    deletedExcludedCount: number;
    missingSizeCount: number;
    needsReconciliationCount?: number;
    distinctObjectCount: number;
    byStory: StorageStoryUsage[];
    byEpisode: StorageEpisodeUsage[];
  };
  pendingOrFailedOperations: MediaDeletionOperation[];
}

export interface MediaDeletionOperation {
  id: string;
  storageObjectId: string | null;
  objectPath: string;
  storyId: string;
  episodeId: string | null;
  ownerUid: string | null;
  requestedByUid: string | null;
  category: string;
  version: number;
  sizeBytes: number;
  status: string;
  versionsFound: number;
  versionsDeleted: number;
  deleteMarkersRemoved: number;
  b2VerifiedRemoved: boolean;
  cdnPurgeStatus: string;
  errorMessage: string | null;
  attempts: number;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface MediaAuditEntry {
  id: string;
  adminId: string | null;
  adminEmail: string;
  action: string;
  target: string;
  targetId: string;
  details: Record<string, unknown>;
  summary: string;
  createdAt: string;
}

export interface StorageInconsistencyItem {
  code: string;
  severity: 'warning' | 'error';
  storyId: string;
  episodeId: string | null;
  storageObjectId?: string | null;
  objectPath: string | null;
  message: string;
}

export interface AdminMediaAnalyticsResponse {
  ok: boolean;
  phase33ColumnsAvailable: boolean;
  usage: CreatorStorageUsageResponse['usage'] & {
    byCreator: StorageCreatorUsage[];
  };
  deletionOperations: MediaDeletionOperation[];
  deletionOpsTableMissing: boolean;
  auditHistory: MediaAuditEntry[];
  inconsistencies: StorageInconsistencyItem[];
}

export interface ArchivedPreviewUrlResult {
  ok: boolean;
  url: string;
  expiresAt: number;
  delivery: 'cdn_signed' | 'authenticated_proxy_stream';
  category: string;
  mimeType: string;
  version: number;
  durationSec: number | null;
  isArchivedPreview: boolean;
}

export interface RestoreVersionResult {
  ok: boolean;
  idempotent?: boolean;
  storageObjectId: string;
  objectPath: string;
  storyId: string;
  episodeId: string | null;
  category: 'audio' | 'video' | 'thumbnail';
  version: number;
  durationSec: number | null;
  durationMeasured?: boolean;
  audioDurationSec?: number | null;
  videoDurationSec?: number | null;
  audioDurationState?: 'verified' | 'unknown' | 'legacy';
  videoDurationState?: 'verified' | 'unknown' | 'legacy';
  audioMediaRevision?: number;
  videoMediaRevision?: number;
  episodeDurationSec?: number | null;
  previousActiveObjectPath?: string | null;
  supersededCount: number;
  episodeUpdated: boolean;
}

export interface DeleteArchivedItemOutcome {
  storageObjectId: string;
  operationId?: string;
  ok: boolean;
  alreadyDeleted?: boolean;
  status?: string;
  code?: string;
  freedBytes?: number;
  versionsFound?: number;
  versionsDeleted?: number;
  deleteMarkersRemoved?: number;
  b2VerifiedRemoved?: boolean;
  cdnPurgeStatus?: string;
  cdnPurgeMessage?: string;
  recoverable?: boolean;
  retryable?: boolean;
  missingPermissionHint?: string;
  error?: string;
}

export interface DeleteArchivedResponse {
  ok: boolean;
  totalRequested: number;
  succeededCount: number;
  failedCount: number;
  skippedCount: number;
  freedBytes: number;
  results: DeleteArchivedItemOutcome[];
}

export async function fetchMediaManager(params?: {
  ownerUid?: string;
  storyId?: string;
  episodeId?: string;
  category?: string;
  status?: string;
  search?: string;
  sort?: 'newest' | 'oldest' | 'version' | 'size';
  page?: number;
  pageSize?: number;
}): Promise<MediaManagerResponse> {
  const qs = new URLSearchParams();
  if (params?.ownerUid) qs.set('ownerUid', params.ownerUid);
  if (params?.storyId) qs.set('storyId', params.storyId);
  if (params?.episodeId) qs.set('episodeId', params.episodeId);
  if (params?.category && params.category !== 'all') qs.set('category', params.category);
  if (params?.status && params.status !== 'all') qs.set('status', params.status);
  if (params?.search?.trim()) qs.set('search', params.search.trim());
  if (params?.sort) qs.set('sort', params.sort);
  if (params?.page) qs.set('page', String(params.page));
  if (params?.pageSize) qs.set('pageSize', String(params.pageSize));
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const res = await fetchApiJson<MediaManagerResponse>(`/api/storage/media-manager${suffix}`, {
    method: 'GET',
  });
  if (!res.ok || !res.data?.ok) {
    throw new Error(res.error || 'Unable to load Media Manager.');
  }
  return res.data;
}

export async function fetchCreatorStorageUsage(ownerUid?: string): Promise<CreatorStorageUsageResponse> {
  const suffix = ownerUid ? `?ownerUid=${encodeURIComponent(ownerUid)}` : '';
  const res = await fetchApiJson<CreatorStorageUsageResponse>(`/api/storage/storage-usage${suffix}`, {
    method: 'GET',
  });
  if (!res.ok || !res.data?.ok) {
    throw new Error(res.error || 'Unable to load storage usage.');
  }
  return res.data;
}

export async function fetchArchivedPreviewUrl(
  storageObjectId: string
): Promise<ArchivedPreviewUrlResult> {
  const res = await fetchApiJson<ArchivedPreviewUrlResult>('/api/storage/archived-preview-url', {
    method: 'POST',
    body: JSON.stringify({ storageObjectId }),
  });
  if (!res.ok || !res.data?.ok || !res.data.url) {
    throw new Error(res.error || 'Unable to open archived preview.');
  }
  return res.data;
}

export async function restoreMediaVersion(
  storageObjectId: string,
  precondition?: {
    expectedRevision: number;
    expectedActivePath?: string | null;
  }
): Promise<RestoreVersionResult> {
  const res = await fetchApiJson<RestoreVersionResult & { code?: string; error?: string }>(
    '/api/storage/restore-version',
    {
      method: 'POST',
      body: JSON.stringify({
        storageObjectId,
        ...(precondition
          ? {
              expectedRevision: precondition.expectedRevision,
              ...(precondition.expectedActivePath !== undefined
                ? { expectedActivePath: precondition.expectedActivePath }
                : {}),
            }
          : {}),
      }),
    }
  );
  if (!res.ok || !res.data?.ok) {
    throw new StorageApiError(
      res.error || res.data?.error || 'Unable to restore media version.',
      res.status || 500,
      res.code || res.data?.code || 'restore_failed'
    );
  }
  if (
    (res.data.category === 'audio' || res.data.category === 'video') &&
    res.data.idempotent !== true &&
    res.data.episodeUpdated !== true
  ) {
    throw new Error(
      'Restore did not update the episode playback reference. Please refresh and verify episode linkage in Media Manager.'
    );
  }
  if (res.data.episodeId) {
    invalidatePlaybackUrlCache(res.data.episodeId);
  }
  invalidateCatalogCaches(res.data.storyId);
  return res.data;
}

export async function deleteArchivedMediaVersions(
  storageObjectIds: string[]
): Promise<DeleteArchivedResponse> {
  const res = await fetchApiJson<DeleteArchivedResponse>('/api/storage/delete-archived', {
    method: 'POST',
    body: JSON.stringify({ storageObjectIds, confirmPermanent: true }),
  });
  if (!res.data || typeof res.data.totalRequested !== 'number') {
    throw new Error(res.error || 'Unable to permanently delete selected media.');
  }
  return res.data;
}

export async function retryMediaDeletionOperation(operationId: string): Promise<{
  ok: boolean;
  recovered?: boolean;
  operationId: string;
  status: string;
  cdnPurgeStatus?: string;
  cdnPurgeMessage?: string;
  error?: string;
}> {
  const res = await fetchApiJson<{
    ok: boolean;
    recovered?: boolean;
    operationId: string;
    status: string;
    cdnPurgeStatus?: string;
    cdnPurgeMessage?: string;
    error?: string;
  }>('/api/storage/retry-deletion', {
    method: 'POST',
    body: JSON.stringify({ operationId }),
  });
  if (!res.ok || !res.data?.ok) {
    throw new Error(res.error || res.data?.error || 'Retry failed.');
  }
  return res.data;
}

export async function fetchAdminMediaAnalytics(): Promise<AdminMediaAnalyticsResponse> {
  return runWithReadRetry(
    async () => {
      const res = await fetchApiJson<AdminMediaAnalyticsResponse>('/api/storage/admin-media-analytics', {
        method: 'GET',
      });
      if (!res.ok || !res.data?.ok) {
        throw new StorageApiError(
          res.error || 'Unable to load platform media analytics.',
          res.status || 503,
          res.code || 'analytics_unavailable'
        );
      }
      return res.data;
    },
    { maxRetries: 2, baseDelayMs: 350 }
  );
}

export async function reconcileMediaAssociations(): Promise<{
  ok: boolean;
  result: Record<string, unknown>;
}> {
  const res = await fetchApiJson<{ ok?: boolean; result?: Record<string, unknown>; error?: string }>(
    '/api/storage/reconcile-media',
    {
      method: 'POST',
    }
  );
  if (!res.ok || !res.data?.ok) {
    throw new Error(res.error || res.data?.error || 'Media reconciliation failed.');
  }
  return { ok: true, result: res.data.result ?? {} };
}

export async function manuallyReconcileMediaObject(input: {
  storageObjectId: string;
  episodeId: string;
  slot: 'audio' | 'video';
}): Promise<{ ok: boolean; result: Record<string, unknown> }> {
  const res = await fetchApiJson<{ ok?: boolean; error?: string; [k: string]: unknown }>(
    '/api/storage/manual-reconcile-media',
    {
      method: 'POST',
      body: JSON.stringify(input),
    }
  );
  if (!res.ok || !res.data?.ok) {
    throw new Error(res.error || res.data?.error || 'Manual media reconciliation failed.');
  }
  return { ok: true, result: res.data };
}

export interface RecordDurationResult {
  ok: boolean;
  updated?: boolean;
  durationSec?: number;
  previousDurationSec?: number | null;
  episodeUpdated?: boolean;
  status?: string;
}

export async function recordStorageObjectDuration(input: {
  storageObjectId: string;
  durationSec: number;
  force?: boolean;
  expectedEpisodeId?: string | null;
  expectedEpisodeIdSet?: boolean;
  expectedObjectPath?: string | null;
  expectedStatus?: string | null;
  expectedCategory?: string | null;
  expectedStoryId?: string | null;
  expectedSlotRevision?: number | null;
}): Promise<RecordDurationResult> {
  const payload: Record<string, unknown> = {
    storageObjectId: input.storageObjectId,
    durationSec: Math.round(input.durationSec),
  };
  if (input.force === true) payload.force = true;
  if (input.expectedEpisodeIdSet || input.expectedEpisodeId !== undefined) {
    payload.expectedEpisodeId = input.expectedEpisodeId ?? null;
  }
  if (input.expectedObjectPath !== undefined && input.expectedObjectPath !== null) {
    payload.expectedObjectPath = input.expectedObjectPath;
  }
  if (input.expectedStatus !== undefined && input.expectedStatus !== null) {
    payload.expectedStatus = input.expectedStatus;
  }
  if (input.expectedCategory !== undefined && input.expectedCategory !== null) {
    payload.expectedCategory = input.expectedCategory;
  }
  if (input.expectedStoryId !== undefined && input.expectedStoryId !== null) {
    payload.expectedStoryId = input.expectedStoryId;
  }
  if (
    typeof input.expectedSlotRevision === 'number' &&
    Number.isFinite(input.expectedSlotRevision) &&
    input.expectedSlotRevision >= 0
  ) {
    payload.expectedSlotRevision = Math.floor(input.expectedSlotRevision);
  }

  const res = await fetchApiJson<RecordDurationResult & { code?: string; error?: string }>(
    '/api/storage/record-object-duration',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    }
  );
  if (!res.ok || !res.data?.ok) {
    throw new StorageApiError(
      res.error || res.data?.error || 'Unable to save media duration.',
      res.status || 500,
      res.code || res.data?.code || 'duration_save_failed'
    );
  }
  return { ...res.data, ok: true };
}

export interface MediaMetadataHealthSummary {
  totalEligible: number;
  verifiedCount: number;
  missingOrInvalidCount: number;
  activeNeedsRepair: number;
  archivedNeedsRepair: number;
  stagedNeedsRepair: number;
  audioNeedsRepair: number;
  videoNeedsRepair: number;
}

export interface MediaMetadataHealthItem {
  id: string;
  storyId: string;
  storyTitle: string;
  episodeId: string | null;
  episodeNumber: number | null;
  episodeTitle: string | null;
  category: 'audio' | 'video' | string;
  status: 'active' | 'superseded' | 'staged' | string;
  version: number;
  sizeBytes: number | null;
  durationSec: number | null;
  originalFileName: string | null;
  objectPath: string;
  audioMediaRevision?: number | null;
  videoMediaRevision?: number | null;
  updatedAt: string;
  createdAt: string;
}

export interface MediaMetadataHealthResponse {
  ok: boolean;
  migrationAvailable: boolean;
  summary: MediaMetadataHealthSummary | null;
  items: MediaMetadataHealthItem[];
  pagination: {
    page: number;
    pageSize: number;
    totalItems: number;
    totalPages: number;
  };
  message?: string;
}

export async function fetchMediaMetadataHealth(params?: {
  status?: 'all' | 'active' | 'superseded' | 'staged';
  category?: 'all' | 'audio' | 'video';
  page?: number;
  pageSize?: number;
}): Promise<MediaMetadataHealthResponse> {
  const qs = new URLSearchParams();
  if (params?.status && params.status !== 'all') qs.set('status', params.status);
  if (params?.category && params.category !== 'all') qs.set('category', params.category);
  if (params?.page) qs.set('page', String(params.page));
  if (params?.pageSize) qs.set('pageSize', String(params.pageSize));
  const query = qs.toString();
  const path = query ? `/api/storage/metadata-health?${query}` : '/api/storage/metadata-health';

  return runWithReadRetry(
    async () => {
      const res = await fetchApiJson<MediaMetadataHealthResponse>(path, { method: 'GET' });
      if (!res.ok || !res.data?.ok) {
        throw new StorageApiError(
          res.error || 'Unable to scan media metadata health.',
          res.status || 503,
          res.code || 'metadata_health_unavailable'
        );
      }
      return res.data;
    },
    { maxRetries: 2, baseDelayMs: 350 }
  );
}
