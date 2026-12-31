/**
 * Lightweight, runtime-safe serialized async writer for playback progress.
 *
 * Guarantees within the same application runtime:
 * - At most ONE active database write per `(scopeId, episodeId)` lane at any moment.
 * - Different users and different episodes run completely independently.
 * - When a write is in flight, newer snapshots wait in a single coalesced slot (no unbounded backlog).
 * - Coalescing preserves authoritative completion and intentional replay semantics.
 * - Completion, replay, and queued-behind-in-flight snapshots are written durably to the pending queue
 *   BEFORE waiting so browser interruption/reload can recover them.
 * - Offline pending flushes share the EXACT same per-user/per-episode lanes and use single-flight
 *   per-scope deduplication.
 * - Pending queue cleanup uses exact snapshot identity + freshness comparison, never blind array overwrite.
 * - Failed writes never poison subsequent queued writes.
 * - Account switches/logouts invalidate in-flight session epochs so old callbacks never touch the new account.
 */

import {
  buildProgressScopeId,
  isSamePendingSnapshotIdentity,
  compareProgressFreshness,
  createProgressSnapshotId,
  enqueuePendingProgress,
  isPermanentProgressWriteError,
  normalizeProgressSnapshot,
  removePendingIfSuperseded,
  removePendingSnapshotByIdentity,
  type PlaybackProgressSnapshot,
} from './progressSync';

export type ProgressWriteStatus =
  | 'persisted'
  | 'coalesced'
  | 'superseded'
  | 'rejected_stale'
  | 'scope_invalidated'
  | 'failed';

export interface ProgressWriteResult {
  ok: boolean;
  status: ProgressWriteStatus;
  snapshot: PlaybackProgressSnapshot;
  error?: unknown;
}

export interface ProgressWriteRequest {
  userId: string;
  snapshot: PlaybackProgressSnapshot;
  source: 'live' | 'offline_flush';
}

export interface PendingQueueStore {
  read: (scopeId: string) => PlaybackProgressSnapshot[];
  write: (scopeId: string, queue: PlaybackProgressSnapshot[]) => void;
}

export type PersistProgressFn = (
  userId: string,
  snapshot: PlaybackProgressSnapshot
) => Promise<void>;

export interface SerializedWriterMetrics {
  enqueued: number;
  dispatched: number;
  succeeded: number;
  failed: number;
  coalesced: number;
  rejectedStale: number;
  scopeInvalidated: number;
  activeLanes: number;
  activeInFlight: number;
  committedMemoryEntries: number;
}

interface PendingJob {
  userId: string;
  snapshot: PlaybackProgressSnapshot;
  source: 'live' | 'offline_flush';
  scopeEpoch: number;
  waiters: Array<(result: ProgressWriteResult) => void>;
}

interface LaneState {
  scopeId: string;
  episodeId: string;
  active: PendingJob | null;
  queued: PendingJob | null;
  pumping: boolean;
}

type RemoteReader = (uid: string, ids: string[]) => Promise<ReadonlyArray<
  Pick<PlaybackProgressSnapshot, 'episodeId' | 'updatedAt' | 'positionSec' | 'durationSec' | 'completed'>
>>;
const OFFLINE_LIMIT = 4;

const MAX_COMMITTED_MEMORIES = 200;

function buildLaneKey(scopeId: string, episodeId: string): string {
  return `${scopeId}|${episodeId}`;
}

export class SerializedProgressWriter {
  readonly sessionEpoch: string;
  private readonly readRemote?: RemoteReader;
  private offlineSlots = OFFLINE_LIMIT;
  private readonly waiting: Array<() => void> = [];

  private readonly persistFn: PersistProgressFn;
  private readonly pendingStore: PendingQueueStore;
  private readonly lanes = new Map<string, LaneState>();
  private readonly committedByKey = new Map<string, PlaybackProgressSnapshot>();
  private readonly scopeEpochs = new Map<string, number>();
  private readonly inFlightFlushes = new Map<string, Promise<void>>();
  private readonly nonRetryableSnapshotIds = new Set<string>();
  private localSeq = 0;

  private metrics = {
    enqueued: 0,
    dispatched: 0,
    succeeded: 0,
    failed: 0,
    coalesced: 0,
    rejectedStale: 0,
    scopeInvalidated: 0,
  };

  constructor(options: {
    persist: PersistProgressFn;
    pendingStore: PendingQueueStore;
    readRemote?: RemoteReader;
    sessionEpoch?: string;
  }) {
    this.readRemote = options.readRemote;
    this.persistFn = options.persist;
    this.pendingStore = options.pendingStore;
    this.sessionEpoch = options.sessionEpoch || `sess-${createProgressSnapshotId()}`;
  }

  private getScopeEpoch(scopeId: string): number {
    return this.scopeEpochs.get(scopeId) ?? 0;
  }

  private recordCommitted(key: string, snapshot: PlaybackProgressSnapshot): void {
    const existing = this.committedByKey.get(key);
    if (existing && compareProgressFreshness(snapshot, existing) < 0) {
      return;
    }
    if (this.committedByKey.has(key)) {
      this.committedByKey.delete(key);
    } else if (this.committedByKey.size >= MAX_COMMITTED_MEMORIES) {
      const oldestKey = this.committedByKey.keys().next().value;
      if (oldestKey !== undefined) {
        this.committedByKey.delete(oldestKey);
      }
    }
    this.committedByKey.set(key, snapshot);
  }

  private isStrictlyStaleAgainst(
    candidate: PlaybackProgressSnapshot,
    reference: PlaybackProgressSnapshot | null | undefined
  ): boolean {
    if (!reference) return false;
    return compareProgressFreshness(candidate, reference) < 0;
  }

  private saveToPendingStore(snapshot: PlaybackProgressSnapshot): void {
    if (snapshot.scopeId === 'guest') return;
    const current = this.pendingStore.read(snapshot.scopeId);
    const next = enqueuePendingProgress(current, snapshot);
    if (next !== current) {
      this.pendingStore.write(snapshot.scopeId, next);
    }
  }

  private cleanupPendingAfterCommit(snapshot: PlaybackProgressSnapshot): void {
    if (snapshot.scopeId === 'guest') return;
    const current = this.pendingStore.read(snapshot.scopeId);
    if (current.length === 0) return;
    const next = removePendingIfSuperseded(current, snapshot);
    if (next.length !== current.length) {
      this.pendingStore.write(snapshot.scopeId, next);
    }
  }

  private removeExactPending(snapshot: PlaybackProgressSnapshot): void {
    if (snapshot.scopeId === 'guest') return;
    const current = this.pendingStore.read(snapshot.scopeId);
    if (current.length === 0) return;
    const next = removePendingSnapshotByIdentity(current, snapshot);
    if (next.length !== current.length) {
      this.pendingStore.write(snapshot.scopeId, next);
    }
  }

  /**
   * Invalidates all queued/in-flight callbacks for `scopeId` (or all scopes if omitted)
   * on sign-out or account switch. NEVER deletes legitimate unsynced pending records
   * from local storage for the original account.
   */
  invalidateScope(scopeId?: string): void {
    if (!scopeId) {
      for (const s of new Set([...this.scopeEpochs.keys(), ...Array.from(this.lanes.values()).map((l) => l.scopeId)])) {
        this.scopeEpochs.set(s, this.getScopeEpoch(s) + 1);
      }
      for (const lane of this.lanes.values()) {
        if (lane.queued) {
          const oldQueued = lane.queued;
          lane.queued = null;
          // Ensure queued live writes remain recoverable under their original account scope
          if (oldQueued.source === 'live') {
            this.saveToPendingStore(oldQueued.snapshot);
          }
          for (const waiter of oldQueued.waiters) {
            this.metrics.scopeInvalidated += 1;
            waiter({
              ok: false,
              status: 'scope_invalidated',
              snapshot: oldQueued.snapshot,
            });
          }
        }
      }
      this.committedByKey.clear();
      this.nonRetryableSnapshotIds.clear();
      this.inFlightFlushes.clear();
      return;
    }

    this.scopeEpochs.set(scopeId, this.getScopeEpoch(scopeId) + 1);
    for (const [key, lane] of Array.from(this.lanes.entries())) {
      if (lane.scopeId !== scopeId) continue;
      if (lane.queued) {
        const oldQueued = lane.queued;
        lane.queued = null;
        if (oldQueued.source === 'live') {
          this.saveToPendingStore(oldQueued.snapshot);
        }
        for (const waiter of oldQueued.waiters) {
          this.metrics.scopeInvalidated += 1;
          waiter({
            ok: false,
            status: 'scope_invalidated',
            snapshot: oldQueued.snapshot,
          });
        }
      }
      if (!lane.active && !lane.queued && !lane.pumping) {
        this.lanes.delete(key);
      }
    }
    for (const key of Array.from(this.committedByKey.keys())) {
      if (key.startsWith(`${scopeId}|`)) {
        this.committedByKey.delete(key);
      }
    }
    this.inFlightFlushes.delete(scopeId);
  }

  /**
   * Enqueues a live or offline-flush playback progress write into its serialized
   * per-user/per-episode lane. Returns a Promise that ALWAYS settles.
   */
  enqueue(request: ProgressWriteRequest): Promise<ProgressWriteResult> {
    const { userId, source } = request;
    if (!userId || request.snapshot.scopeId === 'guest') {
      return Promise.resolve({
        ok: true,
        status: 'superseded',
        snapshot: request.snapshot,
      });
    }

    const isLive = source === 'live';
    const nextSeq =
      isLive
        ? (typeof request.snapshot.seq === 'number' && request.snapshot.seq > 0
            ? Math.floor(request.snapshot.seq)
            : ++this.localSeq)
        : request.snapshot.seq;
    if (isLive && typeof nextSeq === 'number' && nextSeq > this.localSeq) {
      this.localSeq = nextSeq;
    }

    const snapshot = normalizeProgressSnapshot({
      ...request.snapshot,
      snapshotId: request.snapshot.snapshotId || createProgressSnapshotId(),
      ...(isLive
        ? {
            sessionEpoch: request.snapshot.sessionEpoch || this.sessionEpoch,
            seq: nextSeq,
          }
        : {}),
    });

    const key = buildLaneKey(snapshot.scopeId, snapshot.episodeId);
    const scopeEpoch = this.getScopeEpoch(snapshot.scopeId);
    const lane = this.lanes.get(key);

    // Check against already-committed state (even after lane cleanup)
    // Join the original promise even if reconnect arrives during a live save.
    for (const job of [lane?.queued, lane?.active]) {
      if (job && job.scopeEpoch === scopeEpoch &&
          isSamePendingSnapshotIdentity(job.snapshot, snapshot)) {
        return new Promise(resolve => job.waiters.push(resolve));
      }
    }
    const committedRef = this.committedByKey.get(key);
    const highestInFlightRef = lane?.queued?.snapshot ?? lane?.active?.snapshot ?? committedRef;

    if (this.isStrictlyStaleAgainst(snapshot, highestInFlightRef)) {
      this.metrics.rejectedStale += 1;
      // If a stale offline record is superseded by a newer live/committed record, remove it safely
      if (source === 'offline_flush' && committedRef && compareProgressFreshness(snapshot, committedRef) < 0) {
        this.removeExactPending(snapshot);
      }
      return Promise.resolve({
        ok: true,
        status: 'rejected_stale',
        snapshot,
      });
    }

    // Suppress exact redundant duplicate offline record already committed
    if (
      source === 'offline_flush' &&
      committedRef &&
      committedRef.positionSec === snapshot.positionSec &&
      committedRef.durationSec === snapshot.durationSec &&
      committedRef.completed === snapshot.completed &&
      compareProgressFreshness(snapshot, committedRef) === 0
    ) {
      this.cleanupPendingAfterCommit(snapshot);
      return Promise.resolve({
        ok: true,
        status: 'superseded',
        snapshot,
      });
    }

    this.metrics.enqueued += 1;

    return new Promise<ProgressWriteResult>((resolve) => {
      let state = this.lanes.get(key);
      if (!state) {
        state = {
          scopeId: snapshot.scopeId,
          episodeId: snapshot.episodeId,
          active: null,
          queued: null,
          pumping: false,
        };
        this.lanes.set(key, state);
      }

      // Durable persistence guard BEFORE awaiting an in-flight write:
      // Persist immediately when completed, intentional replay, OR queued behind an active write.
      const willQueueBehindActive = Boolean(state.active);
      if (isLive && (snapshot.completed || snapshot.isReplay || willQueueBehindActive)) {
        this.saveToPendingStore(snapshot);
      }

      if (!state.active && !state.queued && !state.pumping) {
        state.queued = {
          userId,
          snapshot,
          source,
          scopeEpoch,
          waiters: [resolve],
        };
        void this.pumpLane(key, state);
        return;
      }

      // Coalesce into the single waiting `queued` slot (bounded memory!)
      if (state.queued) {
        const cmp = compareProgressFreshness(snapshot, state.queued.snapshot);
        if (cmp < 0) {
          this.metrics.rejectedStale += 1;
          if (source === 'offline_flush') {
            this.removeExactPending(snapshot);
          }
          resolve({
            ok: true,
            status: 'rejected_stale',
            snapshot,
          });
          return;
        }
        // Replace older queued snapshot with newer one and preserve all waiters
        const superseded = state.queued;
        this.metrics.coalesced += 1;
        state.queued = {
          userId,
          snapshot,
          source: isLive ? 'live' : superseded.source,
          scopeEpoch,
          waiters: [...superseded.waiters, resolve],
        };
        // Waiters for the superseded entry will settle with the newer snapshot's outcome
        if (isLive && superseded.source === 'offline_flush') {
          this.removeExactPending(superseded.snapshot);
        }
      } else {
        state.queued = {
          userId,
          snapshot,
          source,
          scopeEpoch,
          waiters: [resolve],
        };
      }

      if (!state.pumping && !state.active) {
        void this.pumpLane(key, state);
      }
    });
  }

  private async pumpLane(key: string, lane: LaneState): Promise<void> {
    if (lane.pumping) return;
    lane.pumping = true;

    try {
      while (lane.queued) {
        const job = lane.queued;
        lane.queued = null;

        // If the account signed out or switched before dispatch, keep live/queued work
        // in its original account pending queue and do NOT dispatch under a new session.
        if (this.getScopeEpoch(job.snapshot.scopeId) !== job.scopeEpoch) {
          if (job.source === 'live') {
            this.saveToPendingStore(job.snapshot);
          }
          for (const waiter of job.waiters) {
            this.metrics.scopeInvalidated += 1;
            waiter({
              ok: false,
              status: 'scope_invalidated',
              snapshot: job.snapshot,
            });
          }
          continue;
        }

        // Re-check against committed record right before dispatching
        const committed = this.committedByKey.get(key);
        if (this.isStrictlyStaleAgainst(job.snapshot, committed)) {
          this.metrics.rejectedStale += 1;
          if (job.source === 'offline_flush') {
            this.removeExactPending(job.snapshot);
          }
          for (const waiter of job.waiters) {
            waiter({
              ok: true,
              status: 'rejected_stale',
              snapshot: job.snapshot,
            });
          }
          continue;
        }

        lane.active = job;
        this.metrics.dispatched += 1;

        try {
          await this.persistFn(job.userId, job.snapshot);
          this.metrics.succeeded += 1;

          // Record authoritative commit in bounded memory (for same-runtime stale guards)
          this.recordCommitted(key, job.snapshot);

          // Only touch pending queue if no newer account replaced this scope's epoch
          if (this.getScopeEpoch(job.snapshot.scopeId) === job.scopeEpoch) {
            this.cleanupPendingAfterCommit(job.snapshot);
          } else {
            // Even after logout, cleanup ONLY the exact snapshot that actually committed
            // under its original account scope — never touch any other user's queue.
            this.removeExactPending(job.snapshot);
          }

          for (const waiter of job.waiters) {
            waiter({
              ok: true,
              status: 'persisted',
              snapshot: job.snapshot,
            });
          }
        } catch (err) {
          this.metrics.failed += 1;

          // Track permanent errors so the same record isn't hammered on every `online` event
          if (isPermanentProgressWriteError(err) && job.snapshot.snapshotId) {
            this.nonRetryableSnapshotIds.add(job.snapshot.snapshotId);
          }

          // Re-check freshness before persisting failed record to pending queue so a failed
          // older write NEVER overwrites a newer completion/replay waiting in `lane.queued`.
          const newerQueued = this.lanes.get(key)?.queued?.snapshot;
          const newerCommitted = this.committedByKey.get(key);
          const supersededByNewer =
            (newerQueued && compareProgressFreshness(job.snapshot, newerQueued) < 0) ||
            (newerCommitted && compareProgressFreshness(job.snapshot, newerCommitted) < 0);

          if (!supersededByNewer) {
            this.saveToPendingStore(job.snapshot);
          }

          for (const waiter of job.waiters) {
            waiter({
              ok: false,
              status: 'failed',
              snapshot: job.snapshot,
              error: err,
            });
          }
        } finally {
          lane.active = null;
        }
      }
    } finally {
      lane.pumping = false;
      // Release inactive lane object cleanly once completely drained (prevent memory growth)
      if (!lane.active && !lane.queued && this.lanes.get(key) === lane) {
        this.lanes.delete(key);
      }
    }
  }

  /**
   * Single-flight offline pending progress flush for a single account scope.
   * Every pending record flows through the SAME serialized per-user/per-episode lanes
   * used by live playback writes.
   */
  flushPending(scopeId: string, userId: string): Promise<void> {
    if (!scopeId || scopeId === 'guest' || !userId) {
      return Promise.resolve();
    }
    const existingFlush = this.inFlightFlushes.get(scopeId);
    if (existingFlush) {
      return existingFlush;
    }

    const startEpoch = this.getScopeEpoch(scopeId);
    const flushPromise = (async () => {
      const pending = this.pendingStore.read(scopeId);
      if (pending.length === 0) return;

      // Sort oldest-first only for different episodes? Actually each episode has its own lane,
      // and enqueuePendingProgress already keeps at most 1 latest entry per (scopeId, episodeId).
      const candidates = pending.filter((item) => {
        if (item.scopeId !== scopeId) return false;
        if (item.snapshotId && this.nonRetryableSnapshotIds.has(item.snapshotId)) {
          return false;
        }
        return true;
      });

      if (!candidates.length) return;
      const valid = () => this.getScopeEpoch(scopeId) === startEpoch;
      const remote = new Map<string, Awaited<ReturnType<RemoteReader>>[number]>();
      if (this.readRemote) {
        if (scopeId !== buildProgressScopeId(userId)) return;
        try {
          const rows = await this.readRemote(userId, candidates.map(item => item.episodeId));
          for (const row of rows) {
            if (!Number.isFinite(row.updatedAt) || remote.has(row.episodeId)) return;
            remote.set(row.episodeId, row);
          }
        } catch {
          return; // Retain pending records until a successful scoped lookup.
        }
      }

      let cursor = 0;
      const worker = async () => {
        while (valid() && cursor < candidates.length) {
          const item = candidates[cursor++];
          // Slots are shared even if an old account still has work in flight.
          if (this.offlineSlots) this.offlineSlots--;
          else await new Promise<void>(resolve => this.waiting.push(resolve));
          try {
            if (!valid()) return;
            if (!this.pendingStore.read(scopeId).some(p => isSamePendingSnapshotIdentity(p, item))) continue;
            const row = remote.get(item.episodeId);
            if (row) {
              const reference = { scopeId, storyId: item.storyId, episodeNumber: item.episodeNumber,
                episodeId: row.episodeId, positionSec: row.positionSec, durationSec: row.durationSec,
                updatedAt: row.updatedAt, completed: row.completed };
              if (compareProgressFreshness(item, reference) <= 0) {
                this.removeExactPending(item);
                continue;
              }
            }
            await this.enqueue({ userId, snapshot: item, source: 'offline_flush' });
          } finally {
            const next = this.waiting.shift();
            if (next) next();
            else this.offlineSlots++;
          }
        }
      };
      await Promise.allSettled(Array.from({ length: Math.min(OFFLINE_LIMIT, candidates.length) }, worker));
    })().finally(() => {
      if (this.inFlightFlushes.get(scopeId) === flushPromise) {
        this.inFlightFlushes.delete(scopeId);
      }
    });

    this.inFlightFlushes.set(scopeId, flushPromise);
    return flushPromise;
  }

  /**
   * Wait until a specific `(scopeId, episodeId)` lane is completely idle (useful for tests/diagnostics).
   */
  hasActiveWork(scopeId?: string): boolean {
    if (!scopeId) {
      return this.lanes.size > 0 || this.inFlightFlushes.size > 0;
    }
    if (this.inFlightFlushes.has(scopeId)) return true;
    for (const lane of this.lanes.values()) {
      if (lane.scopeId === scopeId) return true;
    }
    return false;
  }

  getMetrics(): SerializedWriterMetrics {
    let activeInFlight = 0;
    for (const lane of this.lanes.values()) {
      if (lane.active) activeInFlight += 1;
    }
    return {
      ...this.metrics,
      activeLanes: this.lanes.size,
      activeInFlight,
      committedMemoryEntries: this.committedByKey.size,
    };
  }
}
