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
  | 'replay_start'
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
  /** Monotonic playback attempt ID per episode (incremented only on explicit replay). */
  attemptId?: number;
  /** Session-local monotonic write sequence number (never compared blindly across different sessionEpochs). */
  seq?: number;
  /** Unique opaque ID identifying this exact snapshot for race-safe pending queue cleanup. */
  snapshotId?: string;
  /** Opaque runtime session identifier scoping `seq` and `attemptId` comparisons. */
  sessionEpoch?: string;
  /** True only when created by an explicit user replay (`replay_start`). */
  isReplay?: boolean;
}

let snapshotIdCounter = 0;

export function createProgressSnapshotId(): string {
  snapshotIdCounter = (snapshotIdCounter + 1) % 1_000_000;
  const rand = Math.floor(Math.random() * 0x100000).toString(36);
  return `${Date.now().toString(36)}-${snapshotIdCounter.toString(36)}-${rand}`;
}

/**
 * Classifies permanent Supabase/PostgREST validation, authorization, or auth errors
 * that should NOT be aggressively retried in an online loop.
 */
export function isPermanentProgressWriteError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const obj = err as { code?: unknown; status?: unknown; message?: unknown };
  const code = String(obj.code ?? '').toLowerCase();
  const status = typeof obj.status === 'number' ? obj.status : 0;
  const msg = String(obj.message ?? '').toLowerCase();

  if (
    code === '42501' ||
    code === 'pgrst301' ||
    code === '22p02' ||
    code === '23502' ||
    code === '23503' ||
    code === '23514'
  ) {
    return true;
  }
  if (status === 400 || status === 401 || status === 403 || status === 404 || status === 422) {
    return true;
  }
  return (
    msg.includes('permission denied') ||
    msg.includes('row-level security') ||
    msg.includes('jwt expired') ||
    msg.includes('invalid input syntax') ||
    msg.includes('foreign key constraint') ||
    msg.includes('violates check constraint')
  );
}

export interface ProgressSyncDecision {
  saveLocal: boolean;
  syncCloud: boolean;
  reason: ProgressSyncReason;
  snapshotKey: string;
  attemptId: number;
  effectiveCompleted: boolean;
  skippedReason?: 'completed_protected' | 'duplicate' | 'throttled' | 'guest_cloud_skip';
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
  attemptId?: number;
}): string {
  const attemptPart = typeof snap.attemptId === 'number' && snap.attemptId > 0 ? `|a${snap.attemptId}` : '';
  return `${snap.scopeId}|${snap.episodeId}|${snap.positionSec}|${snap.durationSec}|${snap.completed ? 1 : 0}${attemptPart}`;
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
  attemptId?: number;
  seq?: number;
  snapshotId?: string;
  sessionEpoch?: string;
  isReplay?: boolean;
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
    ...(typeof input.attemptId === 'number' && Number.isFinite(input.attemptId) && input.attemptId > 0
      ? { attemptId: Math.floor(input.attemptId) }
      : {}),
    ...(typeof input.seq === 'number' && Number.isFinite(input.seq) && input.seq > 0
      ? { seq: Math.floor(input.seq) }
      : {}),
    ...(typeof input.snapshotId === 'string' && input.snapshotId.trim()
      ? { snapshotId: input.snapshotId.trim().slice(0, 128) }
      : {}),
    ...(typeof input.sessionEpoch === 'string' && input.sessionEpoch.trim()
      ? { sessionEpoch: input.sessionEpoch.trim().slice(0, 128) }
      : {}),
    ...(input.isReplay ? { isReplay: true } : {}),
  };
}

/**
 * Compares two snapshots for the same user & episode to determine ordering without
 * blindly comparing session-local sequence numbers across different page loads.
 * Returns:
 *   1 if `candidate` is strictly newer / authoritative over `existing`
 *  -1 if `existing` is strictly newer / authoritative over `candidate`
 *   0 if equivalent / indistinguishable
 */
export function compareProgressFreshness(
  candidate: PlaybackProgressSnapshot,
  existing: PlaybackProgressSnapshot
): -1 | 0 | 1 {
  if (candidate.scopeId !== existing.scopeId) return -1;

  const sameSession = Boolean(
    candidate.sessionEpoch &&
      existing.sessionEpoch &&
      candidate.sessionEpoch === existing.sessionEpoch
  );

  // Within the same runtime session, monotonic (attemptId, seq) are authoritative even on equal ms timestamps,
  // except a non-replay completed=false can NEVER downgrade completed=true inside the same attempt.
  if (sameSession) {
    const cAttempt = candidate.attemptId ?? 1;
    const eAttempt = existing.attemptId ?? 1;
    if (cAttempt !== eAttempt) return cAttempt > eAttempt ? 1 : -1;

    if (existing.completed && !candidate.completed && !candidate.isReplay) {
      return -1;
    }
    if (candidate.completed && !existing.completed && !existing.isReplay) {
      return 1;
    }

    const cSeq = candidate.seq ?? 0;
    const eSeq = existing.seq ?? 0;
    if (cSeq > 0 && eSeq > 0 && cSeq !== eSeq) {
      return cSeq > eSeq ? 1 : -1;
    }

    if (candidate.updatedAt !== existing.updatedAt) {
      return candidate.updatedAt > existing.updatedAt ? 1 : -1;
    }
    return 0;
  }

  // Across different sessions (or legacy pending records without sessionEpoch):
  // Never blindly compare session-local `seq` values.
  if (candidate.updatedAt === existing.updatedAt) {
    if (candidate.completed !== existing.completed) {
      return candidate.completed ? 1 : -1;
    }
    if (Boolean(candidate.isReplay) !== Boolean(existing.isReplay)) {
      return candidate.isReplay ? 1 : -1;
    }
    return 0;
  }

  const newer = candidate.updatedAt > existing.updatedAt ? candidate : existing;
  const older = candidate.updatedAt > existing.updatedAt ? existing : candidate;
  const newerSign: -1 | 1 = candidate.updatedAt > existing.updatedAt ? 1 : -1;

  // Protect completed state from a non-replay full-duration passive write (e.g., 18/18 completed=false)
  if (
    older.completed &&
    !newer.completed &&
    !newer.isReplay &&
    newer.durationSec > 0 &&
    newer.positionSec >= older.durationSec
  ) {
    return (newerSign * -1) as -1 | 1;
  }

  return newerSign;
}

/**
 * Resolves a local vs remote playback progress conflict.
 * - Strictly isolates accounts: mismatched scopeId never overwrites remote.
 * - Strictly respects intentional rewinding: the newer `updatedAt` timestamp wins,
 *   NEVER `Math.max(positionSec)`.
 * - Protects completion on equal timestamps or non-replay end-of-episode passive writes.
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
  const cmp = compareProgressFreshness(local, remote);
  if (cmp > 0) {
    return {
      winner: local,
      source: 'local',
      reason: local.updatedAt === remote.updatedAt && local.completed !== remote.completed
        ? 'completed_state'
        : 'newer_timestamp',
    };
  }
  if (cmp < 0) {
    return {
      winner: remote,
      source: 'remote',
      reason: local.updatedAt === remote.updatedAt && local.completed !== remote.completed
        ? 'completed_state'
        : 'newer_timestamp',
    };
  }
  return { winner: remote, source: 'remote', reason: 'newer_timestamp' };
}

/**
 * Shared Continue Listening / Library / Resume helpers.
 */
export function isEntryInProgress(entry: {
  positionSec: number;
  durationSec: number;
  completed: boolean;
}): boolean {
  return !entry.completed && Number.isFinite(entry.durationSec) && entry.durationSec > 0 && entry.positionSec > 0;
}

export function getResumeStartPosition(
  entry: { positionSec: number; completed: boolean } | null | undefined,
  customStartSec?: number
): number {
  if (typeof customStartSec === 'number' && Number.isFinite(customStartSec) && customStartSec >= 0) {
    return customStartSec;
  }
  if (entry && !entry.completed && Number.isFinite(entry.positionSec) && entry.positionSec > 2) {
    return entry.positionSec;
  }
  return 0;
}

/**
 * Returns the latest unfinished listening entry for a story, or null if the
 * story's most recent activity is already completed (so completed single-episode
 * stories or finished series do not reappear under Continue Listening).
 */
export function resolveStoryContinueEntry<
  T extends { storyId: string; positionSec: number; durationSec: number; completed: boolean; updatedAt: number },
>(historyEntries: T[], storyId?: string): T | null {
  let latest: T | null = null;
  for (const item of historyEntries) {
    if (storyId && item.storyId !== storyId) continue;
    if (!latest || item.updatedAt > latest.updatedAt) {
      latest = item;
    }
  }
  if (!latest || !isEntryInProgress(latest)) {
    return null;
  }
  return latest;
}

/**
 * Merges remote Supabase listening history with any unsynced local pending progress
 * for the same account so reloading never resurrects stale incomplete data over a
 * newer completed write (while honoring newer intentional replays).
 */
export function mergeHydratedHistoryWithPending<
  T extends {
    id: string;
    userId: string;
    storyId: string;
    storyOwnerUid?: string;
    episodeId: string;
    episodeNumber: number;
    positionSec: number;
    durationSec: number;
    completed: boolean;
    updatedAt: number;
  },
>(scopeId: string, remoteHistory: T[], pendingQueue: PlaybackProgressSnapshot[]): T[] {
  const byEpisode = new Map<string, T>();
  for (const item of remoteHistory) {
    const existing = byEpisode.get(item.episodeId);
    if (!existing || item.updatedAt > existing.updatedAt) {
      byEpisode.set(item.episodeId, item);
    }
  }

  const uid = scopeId.startsWith('user:') ? scopeId.slice(5) : scopeId;
  for (const pending of pendingQueue) {
    if (pending.scopeId !== scopeId) continue;
    const remote = byEpisode.get(pending.episodeId);
    if (!remote) {
      byEpisode.set(pending.episodeId, {
        id: `${uid}_${pending.episodeId}`.slice(0, 128),
        userId: uid,
        storyId: pending.storyId,
        ...(pending.storyOwnerUid ? { storyOwnerUid: pending.storyOwnerUid } : {}),
        episodeId: pending.episodeId,
        episodeNumber: pending.episodeNumber,
        positionSec: pending.positionSec,
        durationSec: pending.durationSec,
        completed: pending.completed,
        updatedAt: pending.updatedAt,
      } as T);
      continue;
    }

    const remoteSnap = normalizeProgressSnapshot({
      scopeId,
      storyId: remote.storyId,
      storyOwnerUid: remote.storyOwnerUid,
      episodeId: remote.episodeId,
      episodeNumber: remote.episodeNumber,
      positionSec: remote.positionSec,
      durationSec: remote.durationSec,
      completed: remote.completed,
      updatedAt: remote.updatedAt,
    });
    const resolved = resolvePlaybackProgressConflict(pending, remoteSnap);
    if (resolved.source === 'local') {
      byEpisode.set(pending.episodeId, {
        ...remote,
        positionSec: resolved.winner.positionSec,
        durationSec: resolved.winner.durationSec,
        completed: resolved.winner.completed,
        updatedAt: resolved.winner.updatedAt,
      });
    }
  }

  return Array.from(byEpisode.values()).sort((a, b) => b.updatedAt - a.updatedAt);
}

const IMMEDIATE_CLOUD_REASONS = new Set<ProgressSyncReason>([
  'pause',
  'episode_change',
  'completed',
  'replay_start',
  'close',
  'pagehide',
  'visibility_hidden',
  'retry',
]);

const PASSIVE_REASONS = new Set<ProgressSyncReason>([
  'tick',
  'pause',
  'close',
  'pagehide',
  'visibility_hidden',
]);

/**
 * Pure per-user/per-episode monotonic write guard ensuring delayed/out-of-order
 * async saves can never overwrite a newer completion or a newer intentional replay.
 */
export class PlaybackWriteTracker {
  private readonly latestByKey = new Map<
    string,
    { attemptId: number; seq: number; updatedAt: number; completed: boolean }
  >();

  private buildKey(scopeId: string, episodeId: string): string {
    return `${scopeId}|${episodeId}`;
  }

  register(meta: {
    scopeId: string;
    episodeId: string;
    attemptId: number;
    seq: number;
    updatedAt: number;
    completed: boolean;
  }): boolean {
    const key = this.buildKey(meta.scopeId, meta.episodeId);
    const current = this.latestByKey.get(key);
    if (current) {
      if (meta.attemptId < current.attemptId) return false;
      if (meta.attemptId === current.attemptId && meta.seq < current.seq) return false;
      if (
        meta.attemptId === current.attemptId &&
        meta.seq === current.seq &&
        current.completed &&
        !meta.completed
      ) {
        return false;
      }
    }
    this.latestByKey.set(key, {
      attemptId: meta.attemptId,
      seq: meta.seq,
      updatedAt: meta.updatedAt,
      completed: meta.completed,
    });
    return true;
  }

  isLatest(meta: {
    scopeId: string;
    episodeId: string;
    attemptId: number;
    seq: number;
  }): boolean {
    const current = this.latestByKey.get(this.buildKey(meta.scopeId, meta.episodeId));
    if (!current) return true;
    if (meta.attemptId < current.attemptId) return false;
    if (meta.attemptId === current.attemptId && meta.seq < current.seq) return false;
    return true;
  }

  clearScope(scopeId?: string): void {
    if (!scopeId) {
      this.latestByKey.clear();
      return;
    }
    const prefix = `${scopeId}|`;
    for (const key of Array.from(this.latestByKey.keys())) {
      if (key.startsWith(prefix)) {
        this.latestByKey.delete(key);
      }
    }
  }
}

/**
 * Pure controller tracking local & cloud save timing, deduplication,
 * completion-attempt lifecycle protection, and stale-write protection per active account.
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
  private readonly attemptByEpisode = new Map<string, number>();
  private readonly completedByEpisode = new Map<
    string,
    { attemptId: number; positionSec: number; durationSec: number; completedAt: number }
  >();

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
    this.attemptByEpisode.clear();
    this.completedByEpisode.clear();
  }

  getAttemptId(episodeId: string): number {
    return this.attemptByEpisode.get(episodeId) ?? 1;
  }

  /**
   * Starts a brand-new intentional playback attempt (e.g., explicit Replay on a completed episode).
   * Passive lifecycle events (pause, close, visibility_hidden, pagehide) MUST NEVER call this.
   */
  startNewAttempt(scopeId: string, episodeId: string): number {
    if (scopeId !== this.activeScopeId) {
      this.setScope(scopeId);
    }
    const nextAttempt = this.getAttemptId(episodeId) + 1;
    this.attemptByEpisode.set(episodeId, nextAttempt);
    this.completedByEpisode.delete(episodeId);
    if (this.lastEpisodeId === episodeId) {
      this.lastLocalSaveAt = 0;
      this.lastCloudSyncAt = 0;
      this.lastLocalKey = '';
      this.lastCloudKey = '';
    }
    return nextAttempt;
  }

  /**
   * Seeds an episode's completion state from hydrated history without issuing any write.
   */
  seedEpisodeCompleted(scopeId: string, episodeId: string, durationSec: number, completedAt = Date.now()): void {
    if (scopeId !== this.activeScopeId) {
      this.setScope(scopeId);
    }
    const attemptId = this.getAttemptId(episodeId);
    const safeDur = Math.max(1, Math.round(durationSec || 1));
    this.completedByEpisode.set(episodeId, {
      attemptId,
      positionSec: safeDur,
      durationSec: safeDur,
      completedAt,
    });
  }

  isEpisodeCompleted(scopeId: string, episodeId: string): boolean {
    if (scopeId !== this.activeScopeId) return false;
    const rec = this.completedByEpisode.get(episodeId);
    if (!rec) return false;
    return rec.attemptId === this.getAttemptId(episodeId);
  }

  evaluate(
    snapshot: PlaybackProgressSnapshot,
    reason: ProgressSyncReason,
    nowMs = Date.now()
  ): ProgressSyncDecision {
    if (snapshot.scopeId !== this.activeScopeId) {
      this.setScope(snapshot.scopeId);
    }

    const episodeChanged = Boolean(this.lastEpisodeId && this.lastEpisodeId !== snapshot.episodeId);
    if (episodeChanged) {
      this.lastLocalSaveAt = 0;
      this.lastCloudSyncAt = 0;
      this.lastLocalKey = '';
      this.lastCloudKey = '';
    }
    this.lastEpisodeId = snapshot.episodeId;

    // Handle explicit replay start establishing a new attempt
    if (reason === 'replay_start') {
      const nextAttempt = this.startNewAttempt(snapshot.scopeId, snapshot.episodeId);
      const replayKey = buildProgressSnapshotKey({ ...snapshot, completed: false, attemptId: nextAttempt });
      this.lastLocalSaveAt = nowMs;
      this.lastLocalKey = replayKey;
      const isGuest = snapshot.scopeId === 'guest';
      if (!isGuest) {
        this.lastCloudSyncAt = nowMs;
        this.lastCloudKey = replayKey;
      }
      return {
        saveLocal: true,
        syncCloud: !isGuest,
        reason,
        snapshotKey: replayKey,
        attemptId: nextAttempt,
        effectiveCompleted: false,
      };
    }

    const attemptId =
      typeof snapshot.attemptId === 'number' && snapshot.attemptId > 0
        ? Math.floor(snapshot.attemptId)
        : this.getAttemptId(snapshot.episodeId);

    // Reject snapshots belonging to an older superseded attempt
    const currentAttempt = this.getAttemptId(snapshot.episodeId);
    if (attemptId < currentAttempt) {
      return {
        saveLocal: false,
        syncCloud: false,
        reason,
        snapshotKey: buildProgressSnapshotKey({ ...snapshot, attemptId }),
        attemptId,
        effectiveCompleted: snapshot.completed,
        skippedReason: 'duplicate',
      };
    }

    const completedRecord = this.completedByEpisode.get(snapshot.episodeId);
    const alreadyCompletedThisAttempt = Boolean(
      completedRecord && completedRecord.attemptId === attemptId
    );

    // CRITICAL INVARIANT:
    // Passive lifecycle events (pause, close, visibility_hidden, pagehide, tick) and seeks
    // on an already-completed episode MUST NEVER overwrite completed=true with completed=false.
    if (alreadyCompletedThisAttempt && !snapshot.completed) {
      if (PASSIVE_REASONS.has(reason) || reason === 'seek' || reason === 'episode_change') {
        return {
          saveLocal: false,
          syncCloud: false,
          reason,
          snapshotKey: buildProgressSnapshotKey({
            ...snapshot,
            completed: true,
            attemptId,
          }),
          attemptId,
          effectiveCompleted: true,
          skippedReason: 'completed_protected',
        };
      }
    }

    // Record completion synchronously BEFORE async cloud write completes
    if (snapshot.completed) {
      this.completedByEpisode.set(snapshot.episodeId, {
        attemptId,
        positionSec: snapshot.positionSec,
        durationSec: snapshot.durationSec,
        completedAt: nowMs,
      });
    }

    const snapshotKey = buildProgressSnapshotKey({ ...snapshot, attemptId });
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
      attemptId,
      effectiveCompleted: snapshot.completed || alreadyCompletedThisAttempt,
      ...(!localDue && !cloudDue
        ? {
            skippedReason:
              snapshotKey === this.lastLocalKey ? 'duplicate' : isGuest ? 'guest_cloud_skip' : 'throttled',
          }
        : {}),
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

export function isSamePendingSnapshotIdentity(
  a: PlaybackProgressSnapshot,
  b: PlaybackProgressSnapshot
): boolean {
  if (a.scopeId !== b.scopeId || a.episodeId !== b.episodeId) return false;
  if (a.snapshotId && b.snapshotId) {
    return a.snapshotId === b.snapshotId;
  }
  if (a.snapshotId || b.snapshotId) {
    return false;
  }
  // Backward-compatible exact field match for legacy stored entries without snapshotId
  return (
    a.positionSec === b.positionSec &&
    a.durationSec === b.durationSec &&
    a.completed === b.completed &&
    a.updatedAt === b.updatedAt &&
    (a.attemptId ?? 1) === (b.attemptId ?? 1)
  );
}

/**
 * Inserts or replaces a pending snapshot per (scopeId, episodeId) while refusing
 * to let a stale snapshot overwrite a strictly newer unsynced snapshot.
 */
export function enqueuePendingProgress(
  queue: PlaybackProgressSnapshot[],
  entry: PlaybackProgressSnapshot
): PlaybackProgressSnapshot[] {
  const existing = queue.find(
    (item) => item.scopeId === entry.scopeId && item.episodeId === entry.episodeId
  );
  if (existing && compareProgressFreshness(entry, existing) < 0) {
    return queue;
  }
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

/**
 * Removes ONLY the exact pending snapshot matching `target` identity,
 * preserving any newer snapshot written while an async flush was in flight.
 */
export function removePendingSnapshotByIdentity(
  queue: PlaybackProgressSnapshot[],
  target: PlaybackProgressSnapshot
): PlaybackProgressSnapshot[] {
  return queue.filter((item) => !isSamePendingSnapshotIdentity(item, target));
}

/**
 * Removes pending entries for (scopeId, episodeId) that are exact matches or
 * strictly superseded by `committed` (never removes a newer pending entry).
 */
export function removePendingIfSuperseded(
  queue: PlaybackProgressSnapshot[],
  committed: PlaybackProgressSnapshot
): PlaybackProgressSnapshot[] {
  return queue.filter((item) => {
    if (item.scopeId !== committed.scopeId || item.episodeId !== committed.episodeId) {
      return true;
    }
    if (isSamePendingSnapshotIdentity(item, committed)) {
      return false;
    }
    // Keep any pending record that is strictly newer than what just committed
    return compareProgressFreshness(committed, item) < 0;
  });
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
