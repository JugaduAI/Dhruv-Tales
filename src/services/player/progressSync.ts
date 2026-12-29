/**
 * Hybrid local + cloud playback progress sync engine.
 *
 * Strategy:
 * - Save lightweight local progress roughly every 5 seconds during playback.
 * - Sync to Supabase roughly every 30 seconds during normal playback.
 * - Immediately flush on meaningful events: pause, episode_change, completed,
 *   close, pagehide, visibility_hidden.
 * - Debounce frequent seeks (2s) and deduplicate identical payloads.
 * - Queue failed cloud writes in a per-account pending queue and retry on reconnect.
 * - Respect intentional rewinding during conflict resolution (latest timestamp wins,
 *   never blindly pick max positionSec).
 * - Strictly isolate guest vs authenticated user storage keys.
 */

export const LOCAL_PROGRESS_SAVE_INTERVAL_MS = 5_000;
export const CLOUD_PROGRESS_SYNC_INTERVAL_MS = 30_000;
export const SEEK_SYNC_DEBOUNCE_MS = 2_000;
export const MAX_PENDING_PROGRESS_QUEUE = 50;

export type ProgressSyncReason =
  | 'tick'
  | 'seek'
  | 'pause'
  | 'episode_change'
  | 'completed'
  | 'close'
  | 'pagehide'
  | 'visibility_hidden'
  | 'retry';

export interface PlaybackProgressSnapshot {
  scopeId: string; // 'guest' or authenticated user uid
  storyId: string;
  storyOwnerUid?: string;
  episodeId: string;
  episodeNumber: number;
  positionSec: number;
  durationSec: number;
  completed: boolean;
  updatedAt: number;
}

export interface ProgressSyncDecision {
  saveLocal: boolean;
  syncCloud: boolean;
  reason: ProgressSyncReason;
  snapshotKey: string;
}

export interface ProgressConflictResolution {
  winner: PlaybackProgressSnapshot;
  source: 'local' | 'remote';
  reason: 'newer_timestamp' | 'completed_state' | 'account_mismatch_keep_remote' | 'episode_mismatch';
}

export const PENDING_PROGRESS_STORAGE_PREFIX = 'dhruv_tales_pending_progress_v2_';

export function buildProgressScopeId(uid: string | null | undefined): string {
  const clean = typeof uid === 'string' ? uid.trim() : '';
  return clean ? `user:${clean}` : 'guest';
}

export function getPendingQueueStorageKey(scopeId: string): string {
  return `${PENDING_PROGRESS_STORAGE_PREFIX}${scopeId}`;
}

export function buildProgressSnapshotKey(snap: {
  scopeId: string;
  episodeId: string;
  positionSec: number;
  durationSec: number;
  completed: boolean;
}): string {
  return `${snap.scopeId}|${snap.episodeId}|${snap.positionSec}|${snap.durationSec}|${snap.completed ? 1 : 0}`;
}

export function normalizeProgressSnapshot(input: {
  scopeId: string;
  storyId: string;
  storyOwnerUid?: string;
  episodeId: string;
  episodeNumber: number;
  positionSec: number;
  durationSec: number;
  completed?: boolean;
  updatedAt?: number;
}): PlaybackProgressSnapshot {
  const rawDur = Number.isFinite(input.durationSec) && input.durationSec > 0 ? input.durationSec : 1;
  const durationSec = Math.max(1, Math.min(86_400, Math.round(rawDur)));
  const rawPos = Number.isFinite(input.positionSec) ? input.positionSec : 0;
  const positionSec = Math.max(0, Math.min(durationSec, Math.round(rawPos)));
  return {
    scopeId: input.scopeId || 'guest',
    storyId: input.storyId,
    ...(input.storyOwnerUid ? { storyOwnerUid: input.storyOwnerUid } : {}),
    episodeId: input.episodeId,
    episodeNumber: Math.max(1, Math.floor(input.episodeNumber || 1)),
    positionSec,
    durationSec,
    completed: Boolean(input.completed),
    updatedAt: Number.isFinite(input.updatedAt) && (input.updatedAt ?? 0) > 0 ? Number(input.updatedAt) : Date.now(),
  };
}

/**
 * Resolves a local vs remote playback progress conflict.
 * - Strictly isolates accounts: mismatched scopeId never overwrites remote.
 * - Strictly respects intentional rewinding: the newer `updatedAt` timestamp wins,
 *   NEVER `Math.max(positionSec)`.
 */
export function resolvePlaybackProgressConflict(
  local: PlaybackProgressSnapshot,
  remote: PlaybackProgressSnapshot
): ProgressConflictResolution {
  if (local.scopeId !== remote.scopeId) {
    return {
      winner: remote,
      source: 'remote',
      reason: 'account_mismatch_keep_remote',
    };
  }
  if (local.episodeId !== remote.episodeId) {
    return {
      winner: local.updatedAt >= remote.updatedAt ? local : remote,
      source: local.updatedAt >= remote.updatedAt ? 'local' : 'remote',
      reason: 'episode_mismatch',
    };
  }
  if (local.updatedAt > remote.updatedAt) {
    return { winner: local, source: 'local', reason: 'newer_timestamp' };
  }
  if (remote.updatedAt > local.updatedAt) {
    return { winner: remote, source: 'remote', reason: 'newer_timestamp' };
  }
  if (local.completed !== remote.completed) {
    return local.completed
      ? { winner: local, source: 'local', reason: 'completed_state' }
      : { winner: remote, source: 'remote', reason: 'completed_state' };
  }
  return { winner: remote, source: 'remote', reason: 'newer_timestamp' };
}

const IMMEDIATE_CLOUD_REASONS = new Set<ProgressSyncReason>([
  'pause',
  'episode_change',
  'completed',
  'close',
  'pagehide',
  'visibility_hidden',
  'retry',
]);

/**
 * Pure controller tracking local & cloud save timing, deduplication, and
 * stale-write protection per active account.
 */
export class PlaybackProgressCoordinator {
  private lastLocalSaveAt = 0;
  private lastCloudSyncAt = 0;
  private lastLocalKey = '';
  private lastCloudKey = '';
  private lastEpisodeId = '';
  private writeSeq = 0;
  private lastAppliedSeq = 0;
  private activeScopeId = 'guest';

  setScope(scopeId: string): void {
    if (this.activeScopeId !== scopeId) {
      this.activeScopeId = scopeId;
      this.reset();
    }
  }

  reset(): void {
    this.lastLocalSaveAt = 0;
    this.lastCloudSyncAt = 0;
    this.lastLocalKey = '';
    this.lastCloudKey = '';
    this.lastEpisodeId = '';
  }

  evaluate(
    snapshot: PlaybackProgressSnapshot,
    reason: ProgressSyncReason,
    nowMs = Date.now()
  ): ProgressSyncDecision {
    if (snapshot.scopeId !== this.activeScopeId) {
      this.setScope(snapshot.scopeId);
    }

    const snapshotKey = buildProgressSnapshotKey(snapshot);
    const episodeChanged = Boolean(this.lastEpisodeId && this.lastEpisodeId !== snapshot.episodeId);
    if (episodeChanged) {
      this.lastLocalSaveAt = 0;
      this.lastCloudSyncAt = 0;
      this.lastLocalKey = '';
      this.lastCloudKey = '';
    }
    this.lastEpisodeId = snapshot.episodeId;

    const isImmediate = IMMEDIATE_CLOUD_REASONS.has(reason) || reason === 'seek';
    const isGuest = snapshot.scopeId === 'guest';

    // Dedupe identical snapshots for both local and cloud
    const localDue =
      snapshotKey !== this.lastLocalKey &&
      (isImmediate ||
        this.lastLocalSaveAt === 0 ||
        nowMs - this.lastLocalSaveAt >= LOCAL_PROGRESS_SAVE_INTERVAL_MS);

    const cloudDue =
      !isGuest &&
      snapshotKey !== this.lastCloudKey &&
      (isImmediate ||
        this.lastCloudSyncAt === 0 ||
        nowMs - this.lastCloudSyncAt >= CLOUD_PROGRESS_SYNC_INTERVAL_MS);

    if (localDue) {
      this.lastLocalSaveAt = nowMs;
      this.lastLocalKey = snapshotKey;
    }
    if (cloudDue) {
      this.lastCloudSyncAt = nowMs;
      this.lastCloudKey = snapshotKey;
    }

    return {
      saveLocal: localDue,
      syncCloud: cloudDue,
      reason,
      snapshotKey,
    };
  }

  nextWriteSeq(): number {
    this.writeSeq += 1;
    return this.writeSeq;
  }

  markWriteCompleted(seq: number): boolean {
    if (seq < this.lastAppliedSeq) return false;
    this.lastAppliedSeq = seq;
    return true;
  }

  /**
   * Re-arms cloud key on failure so retry queue can flush the same position later.
   */
  markCloudFailed(snapshotKey: string): void {
    if (this.lastCloudKey === snapshotKey) {
      this.lastCloudKey = '';
      this.lastCloudSyncAt = 0;
    }
  }
}

export function enqueuePendingProgress(
  queue: PlaybackProgressSnapshot[],
  entry: PlaybackProgressSnapshot
): PlaybackProgressSnapshot[] {
  const filtered = queue.filter(
    (item) => !(item.scopeId === entry.scopeId && item.episodeId === entry.episodeId)
  );
  filtered.push(entry);
  if (filtered.length > MAX_PENDING_PROGRESS_QUEUE) {
    filtered.sort((a, b) => b.updatedAt - a.updatedAt);
    return filtered.slice(0, MAX_PENDING_PROGRESS_QUEUE);
  }
  return filtered;
}

export function readPendingProgressQueue(scopeId: string): PlaybackProgressSnapshot[] {
  if (typeof window === 'undefined' || scopeId === 'guest') return [];
  try {
    const raw = window.localStorage.getItem(getPendingQueueStorageKey(scopeId));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is PlaybackProgressSnapshot =>
        Boolean(item) &&
        typeof item === 'object' &&
        item.scopeId === scopeId &&
        typeof item.episodeId === 'string' &&
        typeof item.storyId === 'string'
    );
  } catch {
    return [];
  }
}

export function writePendingProgressQueue(
  scopeId: string,
  queue: PlaybackProgressSnapshot[]
): void {
  if (typeof window === 'undefined' || scopeId === 'guest') return;
  try {
    const key = getPendingQueueStorageKey(scopeId);
    if (queue.length === 0) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, JSON.stringify(queue));
    }
  } catch {
    // Ignore storage quota errors
  }
}

export function clearPendingProgressQueue(scopeId: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(getPendingQueueStorageKey(scopeId));
  } catch {
    // Ignore storage errors
  }
}
