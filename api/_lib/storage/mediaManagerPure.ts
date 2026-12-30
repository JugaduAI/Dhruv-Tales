/**
 * Pure, runtime-agnostic helpers for Creator Media Manager, Version History,
 * Storage Usage Analytics (NO quotas for creators!), and Reconciliation.
 * Zero Node.js built-ins — safe for Cloudflare Workers, Vercel, Netlify, Node.
 */

export type MediaSlotKind = 'episode' | 'trailer' | 'demo' | 'cover';

export type ManagedObjectStatus =
  | 'active'
  | 'superseded'
  | 'staged'
  | 'pending_delete'
  | 'delete_failed'
  | 'deleted'
  | 'migrated';

export interface MediaObjectUsageRow {
  id?: string;
  objectPath: string;
  storyId: string;
  episodeId?: string | null;
  ownerUid?: string | null;
  category: string;
  mimeType?: string | null;
  sizeBytes: number | null;
  durationSec?: number | null;
  originalFileName?: string | null;
  version: number;
  status: string;
  createdAt?: string | null;
  updatedAt?: string | null;
  lastRestoredAt?: string | null;
  deletedAt?: string | null;
  deletionError?: string | null;
  deletionAttempts?: number | null;
  needsReconciliation?: boolean;
  reconciliationNote?: string | null;
}

export interface StorageStoryBreakdown {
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

export interface StorageEpisodeBreakdown {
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

export interface StorageCreatorBreakdown {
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
 * Actual measured storage usage summary.
 * Intentionally contains NO quota, NO limit, NO remaining, NO percentage,
 * and NO upgrade fields — creators only ever see their actual measured usage.
 */
export interface StorageUsageBreakdown {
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
  byStory: StorageStoryBreakdown[];
  byEpisode: StorageEpisodeBreakdown[];
  byCreator: StorageCreatorBreakdown[];
}

export interface StorageInconsistency {
  code:
    | 'multiple_active_in_slot'
    | 'missing_size_metadata'
    | 'stale_pending_delete'
    | 'failed_delete_operation'
    | 'needs_reconciliation'
    | 'episode_ref_missing_from_registry';
  severity: 'warning' | 'error';
  storyId: string;
  episodeId: string | null;
  objectPath: string | null;
  message: string;
}

const STATUS_DEDUPE_PRIORITY: Record<string, number> = {
  active: 7,
  pending_delete: 6,
  delete_failed: 5,
  staged: 4,
  superseded: 3,
  migrated: 2,
  deleted: 1,
};

/**
 * Formats byte counts into human-readable B / KB / MB / GB / TB strings.
 */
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

export function classifySlotKind(objectPath: string): MediaSlotKind {
  const lower = (objectPath || '').toLowerCase();
  if (lower.includes('/cover/')) return 'cover';
  if (lower.includes('/demo/')) return 'demo';
  if (lower.includes('_trailer/') || lower.includes('/trailer/')) return 'trailer';
  return 'episode';
}

export function extractSlotDirectory(objectPath: string): string {
  const normalized = (objectPath || '').trim();
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(0, idx + 1) : '';
}

export function extractFriendlyExt(objectPath: string): string {
  const clean = (objectPath || '').split('?')[0];
  const dot = clean.lastIndexOf('.');
  if (dot < 0 || dot === clean.length - 1) return '';
  return clean.slice(dot + 1).toUpperCase().slice(0, 6);
}

/**
 * Produces a clean, creator-friendly filename/label without exposing raw B2
 * paths, random asset IDs, or internal hashes.
 */
export function formatFriendlyMediaLabel(input: {
  originalFileName?: string | null;
  category: string;
  version: number;
  episodeNumber?: number | null;
  objectPath: string;
  slotKind?: MediaSlotKind;
}): string {
  const rawName = (input.originalFileName ?? '').trim();
  if (rawName) {
    const base = rawName.replace(/^.*[\\/]/, '').replace(/[\r\n\t]/g, ' ').trim();
    if (base.length >= 2 && base.length <= 140) {
      return base;
    }
  }
  const slotKind = input.slotKind ?? classifySlotKind(input.objectPath);
  const ext = extractFriendlyExt(input.objectPath);
  const catLabel =
    input.category === 'video'
      ? 'Video'
      : input.category === 'thumbnail'
        ? 'Cover Image'
        : 'Audio';
  const scope =
    slotKind === 'trailer'
      ? 'Story Trailer'
      : slotKind === 'demo'
        ? 'Demo Reel'
        : slotKind === 'cover'
          ? 'Story Cover'
          : input.episodeNumber && input.episodeNumber > 0
            ? `Episode ${input.episodeNumber} ${catLabel}`
            : catLabel;
  return ext
    ? `${scope} — Version ${Math.max(1, Math.floor(input.version))} (${ext})`
    : `${scope} — Version ${Math.max(1, Math.floor(input.version))}`;
}

export function mapStatusLabel(status: string): string {
  switch (status) {
    case 'active':
      return 'Active';
    case 'superseded':
      return 'Archived';
    case 'staged':
      return 'Pending Save';
    case 'pending_delete':
      return 'Deleting';
    case 'delete_failed':
      return 'Delete Failed';
    case 'deleted':
      return 'Deleted';
    case 'migrated':
      return 'Migrated';
    default:
      return 'Unknown';
  }
}

export function isEligibleForManualDeletion(status: string): boolean {
  return status === 'superseded' || status === 'staged' || status === 'delete_failed';
}

export function isEligibleForRestore(
  status: string,
  meta?: {
    category?: string;
    slotKind?: MediaSlotKind;
    episodeId?: string | null;
    needsReconciliation?: boolean;
  }
): boolean {
  if (status !== 'superseded') return false;
  if (!meta) return true;
  if (meta.needsReconciliation) return false;
  if (meta.category && meta.category !== 'audio' && meta.category !== 'video') return false;
  if (meta.slotKind && meta.slotKind !== 'episode') return false;
  if (meta.episodeId === null || meta.episodeId === '') return false;
  return true;
}

/**
 * Strips any signed URLs, tokens, secrets, or auth keys before persisting
 * details into audit_logs.
 */
export function sanitizeMediaAuditDetails(
  details: Record<string, unknown>
): Record<string, unknown> {
  const forbiddenKeyRe = /url|token|secret|signature|md5|authorization|cookie|accesskey|apikey|password/i;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(details)) {
    if (forbiddenKeyRe.test(k)) continue;
    if (typeof v === 'string' && /^https?:\/\//i.test(v)) continue;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = sanitizeMediaAuditDetails(v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Aggregates actual measured storage usage strictly from DB metadata rows.
 * - Deduplicates shared object paths so the same physical file is never double-counted.
 * - Excludes confirmed physically deleted files ('deleted').
 * - Keeps 'pending_delete' and 'delete_failed' counted until removal is verified.
 * - Tracks missing/incomplete size metadata honestly without fabricating sizes.
 * - NEVER returns quotas, limits, remaining space, or percentage-of-limit values.
 */
export function computeStorageUsageBreakdown(
  rows: MediaObjectUsageRow[],
  lookups?: {
    storyNames?: Record<string, string>;
    episodeMeta?: Record<string, { title: string; episodeNumber: number }>;
    ownerLabels?: Record<string, string>;
  }
): StorageUsageBreakdown {
  const deduped = new Map<string, MediaObjectUsageRow>();

  for (const row of rows) {
    const key = (row.objectPath || '').trim();
    if (!key) continue;
    const prev = deduped.get(key);
    if (!prev) {
      deduped.set(key, row);
      continue;
    }
    const prevPrio = STATUS_DEDUPE_PRIORITY[prev.status] ?? 0;
    const curPrio = STATUS_DEDUPE_PRIORITY[row.status] ?? 0;
    if (curPrio > prevPrio) {
      deduped.set(key, row);
    } else if (curPrio === prevPrio) {
      const prevSize = typeof prev.sizeBytes === 'number' && prev.sizeBytes > 0 ? prev.sizeBytes : 0;
      const curSize = typeof row.sizeBytes === 'number' && row.sizeBytes > 0 ? row.sizeBytes : 0;
      if (curSize > prevSize) {
        deduped.set(key, row);
      }
    }
  }

  let activeAudioBytes = 0;
  let activeVideoBytes = 0;
  let archivedAudioBytes = 0;
  let archivedVideoBytes = 0;
  let stagedBytes = 0;
  let otherMediaBytes = 0;
  let pendingDeletionBytes = 0;
  let activeFileCount = 0;
  let archivedFileCount = 0;
  let stagedFileCount = 0;
  let pendingDeletionCount = 0;
  let deletedExcludedCount = 0;
  let missingSizeCount = 0;
  let needsReconciliationCount = 0;

  const byStoryMap = new Map<string, StorageStoryBreakdown>();
  const byEpisodeMap = new Map<string, StorageEpisodeBreakdown>();
  const byCreatorMap = new Map<string, { entry: StorageCreatorBreakdown; stories: Set<string> }>();

  for (const row of deduped.values()) {
    if (row.status === 'deleted') {
      deletedExcludedCount += 1;
      continue;
    }

    const hasValidSize =
      typeof row.sizeBytes === 'number' && Number.isFinite(row.sizeBytes) && row.sizeBytes > 0;
    const size = hasValidSize ? Math.floor(row.sizeBytes as number) : 0;
    if (!hasValidSize) {
      missingSizeCount += 1;
    }
    if (row.needsReconciliation) {
      needsReconciliationCount += 1;
    }

    const isPending = row.status === 'pending_delete' || row.status === 'delete_failed';
    const isArchived = row.status === 'superseded';
    const isStaged = row.status === 'staged';
    const isActive = row.status === 'active';
    const cat = row.category === 'video' ? 'video' : row.category === 'audio' ? 'audio' : 'other';

    if (isActive) {
      activeFileCount += 1;
      if (cat === 'audio') activeAudioBytes += size;
      else if (cat === 'video') activeVideoBytes += size;
      else otherMediaBytes += size;
    } else if (isArchived) {
      archivedFileCount += 1;
      if (cat === 'audio') archivedAudioBytes += size;
      else if (cat === 'video') archivedVideoBytes += size;
      else otherMediaBytes += size;
    } else if (isStaged) {
      stagedFileCount += 1;
      stagedBytes += size;
    } else if (isPending) {
      pendingDeletionCount += 1;
      pendingDeletionBytes += size;
    } else {
      otherMediaBytes += size;
    }

    const storyId = row.storyId || 'unknown';
    let storyEntry = byStoryMap.get(storyId);
    if (!storyEntry) {
      storyEntry = {
        storyId,
        storyTitle: lookups?.storyNames?.[storyId] || storyId,
        ownerUid: row.ownerUid ?? null,
        activeBytes: 0,
        archivedBytes: 0,
        pendingDeletionBytes: 0,
        totalBytes: 0,
        fileCount: 0,
        activeCount: 0,
        archivedCount: 0,
        missingSizeCount: 0,
      };
      byStoryMap.set(storyId, storyEntry);
    }
    storyEntry.totalBytes += size;
    storyEntry.fileCount += 1;
    if (!hasValidSize) storyEntry.missingSizeCount += 1;
    if (isActive) {
      storyEntry.activeBytes += size;
      storyEntry.activeCount += 1;
    } else if (isArchived) {
      storyEntry.archivedBytes += size;
      storyEntry.archivedCount += 1;
    } else if (isPending) {
      storyEntry.pendingDeletionBytes += size;
    }

    if (row.episodeId) {
      const epKey = `${storyId}:${row.episodeId}`;
      let epEntry = byEpisodeMap.get(epKey);
      if (!epEntry) {
        const meta = lookups?.episodeMeta?.[row.episodeId];
        epEntry = {
          storyId,
          episodeId: row.episodeId,
          episodeNumber: meta?.episodeNumber ?? null,
          episodeTitle: meta?.title || `Episode`,
          activeAudioBytes: 0,
          activeVideoBytes: 0,
          archivedAudioBytes: 0,
          archivedVideoBytes: 0,
          pendingDeletionBytes: 0,
          totalBytes: 0,
          fileCount: 0,
          missingSizeCount: 0,
        };
        byEpisodeMap.set(epKey, epEntry);
      }
      epEntry.totalBytes += size;
      epEntry.fileCount += 1;
      if (!hasValidSize) epEntry.missingSizeCount += 1;
      if (isActive && cat === 'audio') epEntry.activeAudioBytes += size;
      else if (isActive && cat === 'video') epEntry.activeVideoBytes += size;
      else if (isArchived && cat === 'audio') epEntry.archivedAudioBytes += size;
      else if (isArchived && cat === 'video') epEntry.archivedVideoBytes += size;
      else if (isPending) epEntry.pendingDeletionBytes += size;
    }

    const ownerUid = row.ownerUid || 'unknown';
    let creatorBucket = byCreatorMap.get(ownerUid);
    if (!creatorBucket) {
      creatorBucket = {
        entry: {
          ownerUid,
          ownerLabel: lookups?.ownerLabels?.[ownerUid] || (ownerUid === 'unknown' ? 'Unassigned' : ownerUid.slice(0, 8)),
          activeBytes: 0,
          archivedBytes: 0,
          pendingDeletionBytes: 0,
          totalBytes: 0,
          audioBytes: 0,
          videoBytes: 0,
          otherBytes: 0,
          storyCount: 0,
          fileCount: 0,
          missingSizeCount: 0,
        },
        stories: new Set<string>(),
      };
      byCreatorMap.set(ownerUid, creatorBucket);
    }
    creatorBucket.entry.totalBytes += size;
    creatorBucket.entry.fileCount += 1;
    creatorBucket.stories.add(storyId);
    if (!hasValidSize) creatorBucket.entry.missingSizeCount += 1;
    if (isActive) creatorBucket.entry.activeBytes += size;
    else if (isArchived) creatorBucket.entry.archivedBytes += size;
    else if (isPending) creatorBucket.entry.pendingDeletionBytes += size;
    if (cat === 'audio') creatorBucket.entry.audioBytes += size;
    else if (cat === 'video') creatorBucket.entry.videoBytes += size;
    else creatorBucket.entry.otherBytes += size;
  }

  const totalUsedBytes =
    activeAudioBytes +
    activeVideoBytes +
    archivedAudioBytes +
    archivedVideoBytes +
    stagedBytes +
    otherMediaBytes +
    pendingDeletionBytes;

  const reclaimableArchivedBytes = archivedAudioBytes + archivedVideoBytes + stagedBytes;

  return {
    activeAudioBytes,
    activeVideoBytes,
    archivedAudioBytes,
    archivedVideoBytes,
    stagedBytes,
    otherMediaBytes,
    totalUsedBytes,
    reclaimableArchivedBytes,
    pendingDeletionBytes,
    activeFileCount,
    archivedFileCount,
    stagedFileCount,
    pendingDeletionCount,
    deletedExcludedCount,
    missingSizeCount,
    needsReconciliationCount,
    distinctObjectCount: deduped.size,
    byStory: Array.from(byStoryMap.values()).sort((a, b) => b.totalBytes - a.totalBytes),
    byEpisode: Array.from(byEpisodeMap.values()).sort(
      (a, b) => (a.episodeNumber ?? 999999) - (b.episodeNumber ?? 999999) || b.totalBytes - a.totalBytes
    ),
    byCreator: Array.from(byCreatorMap.values())
      .map(({ entry, stories }) => ({ ...entry, storyCount: stories.size }))
      .sort((a, b) => b.totalBytes - a.totalBytes),
  };
}

/**
 * Detects database-level storage inconsistencies without scanning Backblaze B2.
 */
export function detectStorageInconsistencies(
  rows: MediaObjectUsageRow[],
  options?: {
    episodeReferencedPaths?: Array<{
      storyId: string;
      episodeId: string;
      objectPath: string;
    }>;
    nowMs?: number;
    stalePendingMs?: number;
  }
): StorageInconsistency[] {
  const issues: StorageInconsistency[] = [];
  const nowMs = options?.nowMs ?? Date.now();
  const stalePendingMs = options?.stalePendingMs ?? 15 * 60 * 1000;

  const activeBySlot = new Map<string, MediaObjectUsageRow[]>();
  const knownPaths = new Set<string>();

  for (const row of rows) {
    if (row.objectPath) knownPaths.add(row.objectPath);

    if (row.status === 'active') {
      const slot = extractSlotDirectory(row.objectPath);
      if (slot) {
        const list = activeBySlot.get(slot) ?? [];
        list.push(row);
        activeBySlot.set(slot, list);
      }
    }

    if (
      row.status !== 'deleted' &&
      (row.sizeBytes === null || row.sizeBytes === undefined || row.sizeBytes <= 0)
    ) {
      issues.push({
        code: 'missing_size_metadata',
        severity: 'warning',
        storyId: row.storyId,
        episodeId: row.episodeId ?? null,
        objectPath: row.objectPath,
        message: 'Size metadata is missing or zero for this media record.',
      });
    }

    if (row.status === 'delete_failed') {
      issues.push({
        code: 'failed_delete_operation',
        severity: 'error',
        storyId: row.storyId,
        episodeId: row.episodeId ?? null,
        objectPath: row.objectPath,
        message: row.deletionError || 'A manual permanent deletion failed and needs retry.',
      });
    }

    if (row.status === 'pending_delete') {
      const updatedMs = row.updatedAt ? Date.parse(row.updatedAt) : NaN;
      if (Number.isFinite(updatedMs) && nowMs - updatedMs >= stalePendingMs) {
        issues.push({
          code: 'stale_pending_delete',
          severity: 'warning',
          storyId: row.storyId,
          episodeId: row.episodeId ?? null,
          objectPath: row.objectPath,
          message: 'Deletion operation has been pending longer than expected; retry to finalize safely.',
        });
      }
    }
  }

  for (const [slot, activeRows] of activeBySlot.entries()) {
    if (activeRows.length > 1) {
      issues.push({
        code: 'multiple_active_in_slot',
        severity: 'error',
        storyId: activeRows[0].storyId,
        episodeId: activeRows[0].episodeId ?? null,
        objectPath: slot,
        message: `Detected ${activeRows.length} active records inside the same media slot.`,
      });
    }
  }

  for (const ref of options?.episodeReferencedPaths ?? []) {
    if (ref.objectPath && ref.objectPath.startsWith('Dhruv-Tales/') && !knownPaths.has(ref.objectPath)) {
      issues.push({
        code: 'episode_ref_missing_from_registry',
        severity: 'warning',
        storyId: ref.storyId,
        episodeId: ref.episodeId,
        objectPath: ref.objectPath,
        message: 'Episode references a storage path not present in storage_objects metadata.',
      });
    }
  }

  return issues;
}
