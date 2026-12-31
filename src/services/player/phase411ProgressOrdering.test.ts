import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildProgressScopeId,
  CLOUD_PROGRESS_SYNC_INTERVAL_MS,
  compareProgressFreshness,
  createProgressSnapshotId,
  enqueuePendingProgress,
  getResumeStartPosition,
  mergeHydratedHistoryWithPending,
  normalizeProgressSnapshot,
  PlaybackProgressCoordinator,
  removePendingIfSuperseded,
  removePendingSnapshotByIdentity,
  resolveStoryContinueEntry,
  type PlaybackProgressSnapshot,
} from './progressSync';
import {
  SerializedProgressWriter,
  type PendingQueueStore,
} from './progressWriteQueue';
import { buildListeningHistoryPayload } from '../supabase/activityPersistence';

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const SCOPE_A = buildProgressScopeId(USER_A);
const SCOPE_B = buildProgressScopeId(USER_B);

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMemoryPendingStore(): PendingQueueStore & {
  data: Map<string, PlaybackProgressSnapshot[]>;
} {
  const data = new Map<string, PlaybackProgressSnapshot[]>();
  return {
    data,
    read(scopeId: string) {
      return [...(data.get(scopeId) ?? [])];
    },
    write(scopeId: string, queue: PlaybackProgressSnapshot[]) {
      if (queue.length === 0) {
        data.delete(scopeId);
      } else {
        data.set(scopeId, [...queue]);
      }
    },
  };
}

interface MockDbRow {
  id: string;
  user_id: string;
  story_id: string;
  story_owner_uid: string | null;
  episode_id: string;
  episode_number: number;
  position_sec: number;
  duration_sec: number;
  completed: boolean;
  updated_at: string;
}

function createMockDb() {
  const rows = new Map<string, MockDbRow>();
  const dispatchLog: Array<{
    key: string;
    userId: string;
    episodeId: string;
    positionSec: number;
    durationSec: number;
    completed: boolean;
    startedAt: number;
  }> = [];
  let inFlightGlobal = 0;
  const inFlightByKey = new Map<string, number>();
  let maxInFlightByKey = 0;
  let maxInFlightGlobal = 0;
  let seqTick = 0;

  const upsert = (userId: string, snapshot: PlaybackProgressSnapshot) => {
    const key = `${userId}|${snapshot.episodeId}`;
    const payload = buildListeningHistoryPayload(userId, {
      storyId: snapshot.storyId,
      storyOwnerUid: snapshot.storyOwnerUid,
      episodeId: snapshot.episodeId,
      episodeNumber: snapshot.episodeNumber,
      positionSec: snapshot.positionSec,
      durationSec: snapshot.durationSec,
      completed: snapshot.completed,
    });
    rows.set(key, payload);
  };

  const trackEnter = (userId: string, snapshot: PlaybackProgressSnapshot) => {
    const key = `${userId}|${snapshot.episodeId}`;
    const nextKeyCount = (inFlightByKey.get(key) ?? 0) + 1;
    inFlightByKey.set(key, nextKeyCount);
    maxInFlightByKey = Math.max(maxInFlightByKey, nextKeyCount);
    inFlightGlobal += 1;
    maxInFlightGlobal = Math.max(maxInFlightGlobal, inFlightGlobal);
    dispatchLog.push({
      key,
      userId,
      episodeId: snapshot.episodeId,
      positionSec: snapshot.positionSec,
      durationSec: snapshot.durationSec,
      completed: snapshot.completed,
      startedAt: ++seqTick,
    });
  };

  const trackExit = (userId: string, snapshot: PlaybackProgressSnapshot) => {
    const key = `${userId}|${snapshot.episodeId}`;
    const nextKeyCount = Math.max(0, (inFlightByKey.get(key) ?? 1) - 1);
    inFlightByKey.set(key, nextKeyCount);
    inFlightGlobal = Math.max(0, inFlightGlobal - 1);
  };

  return {
    rows,
    dispatchLog,
    getMaxInFlightByKey: () => maxInFlightByKey,
    getMaxInFlightGlobal: () => maxInFlightGlobal,
    getRow: (userId: string, episodeId: string) => rows.get(`${userId}|${episodeId}`),
    upsert,
    trackEnter,
    trackExit,
  };
}

function rowToHistory(row: MockDbRow, updatedAtMs: number) {
  return {
    id: row.id,
    userId: row.user_id,
    storyId: row.story_id,
    ...(row.story_owner_uid ? { storyOwnerUid: row.story_owner_uid } : {}),
    episodeId: row.episode_id,
    episodeNumber: row.episode_number,
    positionSec: row.position_sec,
    durationSec: row.duration_sec,
    completed: row.completed,
    updatedAt: updatedAtMs,
  };
}

test('Test A: exact 18s audio async race keeps completed=true when pause is already in flight', async () => {
  const db = createMockDb();
  const store = createMemoryPendingStore();
  const gate1 = createDeferred();
  let callIndex = 0;

  const writer = new SerializedProgressWriter({
    pendingStore: store,
    sessionEpoch: 'sess-a',
    persist: async (userId, snapshot) => {
      db.trackEnter(userId, snapshot);
      const idx = ++callIndex;
      try {
        if (idx === 1) {
          await gate1.promise;
        }
        db.upsert(userId, snapshot);
      } finally {
        db.trackExit(userId, snapshot);
      }
    },
  });

  // In-flight pause at 18/18 completed=false
  const pPause = writer.enqueue({
    userId: USER_A,
    source: 'live',
    snapshot: normalizeProgressSnapshot({
      scopeId: SCOPE_A,
      storyId: 'story-qa-audio',
      episodeId: 'ep-audio-v3',
      episodeNumber: 1,
      positionSec: 18,
      durationSec: 18,
      completed: false,
      updatedAt: 18_000,
      attemptId: 1,
      seq: 1,
    }),
  });

  // While pause is still unresolved, authoritative completion arrives
  const pComplete = writer.enqueue({
    userId: USER_A,
    source: 'live',
    snapshot: normalizeProgressSnapshot({
      scopeId: SCOPE_A,
      storyId: 'story-qa-audio',
      episodeId: 'ep-audio-v3',
      episodeNumber: 1,
      positionSec: 18,
      durationSec: 18,
      completed: true,
      updatedAt: 18_010,
      attemptId: 1,
      seq: 2,
    }),
  });

  // Completion MUST NOT overtake the active pause request
  assert.equal(db.dispatchLog.length, 1);
  assert.equal(db.getMaxInFlightByKey(), 1);
  // Completion is durably persisted in pending store BEFORE pause finishes
  assert.equal(store.read(SCOPE_A)[0]?.completed, true);

  gate1.resolve();
  const [resPause, resComplete] = await Promise.all([pPause, pComplete]);

  assert.equal(resPause.ok, true);
  assert.equal(resComplete.ok, true);
  assert.equal(db.getMaxInFlightByKey(), 1);
  assert.equal(db.dispatchLog.length, 2);

  // Subsequent close/pause/pagehide cannot downgrade completion
  const resClose = await writer.enqueue({
    userId: USER_A,
    source: 'live',
    snapshot: normalizeProgressSnapshot({
      scopeId: SCOPE_A,
      storyId: 'story-qa-audio',
      episodeId: 'ep-audio-v3',
      episodeNumber: 1,
      positionSec: 18,
      durationSec: 18,
      completed: false,
      updatedAt: 18_200,
      attemptId: 1,
      seq: 3,
    }),
  });
  assert.equal(resClose.status, 'rejected_stale');

  const finalRow = db.getRow(USER_A, 'ep-audio-v3');
  assert.ok(finalRow);
  assert.equal(finalRow.position_sec, 18);
  assert.equal(finalRow.duration_sec, 18);
  assert.equal(finalRow.completed, true);
  assert.equal(store.read(SCOPE_A).length, 0);

  const hydrated = mergeHydratedHistoryWithPending(SCOPE_A, [rowToHistory(finalRow, 18_010)], store.read(SCOPE_A));
  assert.equal(resolveStoryContinueEntry(hydrated, 'story-qa-audio'), null);
  assert.equal(getResumeStartPosition(hydrated[0]), 0);
});

test('Test B: exact 24s video async race keeps completed=true when incomplete write is in flight', async () => {
  const db = createMockDb();
  const store = createMemoryPendingStore();
  const gate1 = createDeferred();
  let callIndex = 0;

  const writer = new SerializedProgressWriter({
    pendingStore: store,
    sessionEpoch: 'sess-b',
    persist: async (userId, snapshot) => {
      db.trackEnter(userId, snapshot);
      const idx = ++callIndex;
      try {
        if (idx === 1) await gate1.promise;
        db.upsert(userId, snapshot);
      } finally {
        db.trackExit(userId, snapshot);
      }
    },
  });

  const p1 = writer.enqueue({
    userId: USER_A,
    source: 'live',
    snapshot: normalizeProgressSnapshot({
      scopeId: SCOPE_A,
      storyId: 'story-qa-video',
      episodeId: 'ep-video-v3',
      episodeNumber: 1,
      positionSec: 24,
      durationSec: 24,
      completed: false,
      updatedAt: 24_000,
      attemptId: 1,
      seq: 1,
    }),
  });

  const p2 = writer.enqueue({
    userId: USER_A,
    source: 'live',
    snapshot: normalizeProgressSnapshot({
      scopeId: SCOPE_A,
      storyId: 'story-qa-video',
      episodeId: 'ep-video-v3',
      episodeNumber: 1,
      positionSec: 24,
      durationSec: 24,
      completed: true,
      updatedAt: 24_050,
      attemptId: 1,
      seq: 2,
    }),
  });

  assert.equal(db.getMaxInFlightByKey(), 1);
  gate1.resolve();
  await Promise.all([p1, p2]);

  const row = db.getRow(USER_A, 'ep-video-v3');
  assert.ok(row);
  assert.equal(row.position_sec, 24);
  assert.equal(row.duration_sec, 24);
  assert.equal(row.completed, true);
  assert.equal(db.getMaxInFlightByKey(), 1);
});

test('Test C: rapid delayed writes coalesce cleanly, settle all promises, and keep completion', async () => {
  const db = createMockDb();
  const store = createMemoryPendingStore();
  const gate1 = createDeferred();
  let idx = 0;

  const writer = new SerializedProgressWriter({
    pendingStore: store,
    sessionEpoch: 'sess-c',
    persist: async (userId, snapshot) => {
      db.trackEnter(userId, snapshot);
      const myIdx = ++idx;
      try {
        if (myIdx === 1) await gate1.promise;
        db.upsert(userId, snapshot);
      } finally {
        db.trackExit(userId, snapshot);
      }
    },
  });

  const promises = [
    writer.enqueue({
      userId: USER_A,
      source: 'live',
      snapshot: normalizeProgressSnapshot({ scopeId: SCOPE_A, storyId: 's1', episodeId: 'e1', episodeNumber: 1, positionSec: 5, durationSec: 18, completed: false, updatedAt: 5_000, attemptId: 1, seq: 1 }),
    }),
    writer.enqueue({
      userId: USER_A,
      source: 'live',
      snapshot: normalizeProgressSnapshot({ scopeId: SCOPE_A, storyId: 's1', episodeId: 'e1', episodeNumber: 1, positionSec: 10, durationSec: 18, completed: false, updatedAt: 10_000, attemptId: 1, seq: 2 }),
    }),
    writer.enqueue({
      userId: USER_A,
      source: 'live',
      snapshot: normalizeProgressSnapshot({ scopeId: SCOPE_A, storyId: 's1', episodeId: 'e1', episodeNumber: 1, positionSec: 15, durationSec: 18, completed: false, updatedAt: 15_000, attemptId: 1, seq: 3 }),
    }),
    writer.enqueue({
      userId: USER_A,
      source: 'live',
      snapshot: normalizeProgressSnapshot({ scopeId: SCOPE_A, storyId: 's1', episodeId: 'e1', episodeNumber: 1, positionSec: 18, durationSec: 18, completed: true, updatedAt: 18_000, attemptId: 1, seq: 4 }),
    }),
    // Late close / visibility / pagehide attempting completed=false
    writer.enqueue({
      userId: USER_A,
      source: 'live',
      snapshot: normalizeProgressSnapshot({ scopeId: SCOPE_A, storyId: 's1', episodeId: 'e1', episodeNumber: 1, positionSec: 18, durationSec: 18, completed: false, updatedAt: 18_100, attemptId: 1, seq: 5 }),
    }),
  ];

  assert.equal(db.dispatchLog.length, 1);
  gate1.resolve();
  const results = await Promise.all(promises);

  assert.equal(results.length, 5);
  assert.equal(db.getMaxInFlightByKey(), 1);
  // 1 active + 1 coalesced final completion = only 2 DB writes total!
  assert.equal(db.dispatchLog.length, 2);
  assert.ok(writer.getMetrics().coalesced >= 2);
  assert.equal(db.getRow(USER_A, 'e1')?.completed, true);
  assert.equal(writer.getMetrics().activeLanes, 0);
});

test('Test D: incomplete 24s video paused at 7s remains incomplete and resumes at 7s', async () => {
  const db = createMockDb();
  const store = createMemoryPendingStore();
  const writer = new SerializedProgressWriter({
    pendingStore: store,
    sessionEpoch: 'sess-d',
    persist: async (userId, snapshot) => {
      db.upsert(userId, snapshot);
    },
  });

  await writer.enqueue({
    userId: USER_A,
    source: 'live',
    snapshot: normalizeProgressSnapshot({
      scopeId: SCOPE_A,
      storyId: 'story-qa-video',
      episodeId: 'ep-video-v3',
      episodeNumber: 1,
      positionSec: 7,
      durationSec: 24,
      completed: false,
      updatedAt: 7_000,
      attemptId: 1,
      seq: 1,
    }),
  });

  const row = db.getRow(USER_A, 'ep-video-v3');
  assert.ok(row);
  assert.equal(row.position_sec, 7);
  assert.equal(row.duration_sec, 24);
  assert.equal(row.completed, false);

  const hydrated = [rowToHistory(row, 7_000)];
  assert.ok(resolveStoryContinueEntry(hydrated, 'story-qa-video'));
  assert.equal(getResumeStartPosition(hydrated[0]), 7);
});

test('Test E: intentional replay during in-flight completion persists 6/18 completed=false', async () => {
  const db = createMockDb();
  const store = createMemoryPendingStore();
  const gate1 = createDeferred();
  let idx = 0;

  const writer = new SerializedProgressWriter({
    pendingStore: store,
    sessionEpoch: 'sess-e',
    persist: async (userId, snapshot) => {
      db.trackEnter(userId, snapshot);
      const myIdx = ++idx;
      try {
        if (myIdx === 1) await gate1.promise;
        db.upsert(userId, snapshot);
      } finally {
        db.trackExit(userId, snapshot);
      }
    },
  });

  // Attempt 1 completion in flight
  const pAttempt1 = writer.enqueue({
    userId: USER_A,
    source: 'live',
    snapshot: normalizeProgressSnapshot({
      scopeId: SCOPE_A,
      storyId: 's1',
      episodeId: 'ep-audio-v3',
      episodeNumber: 1,
      positionSec: 18,
      durationSec: 18,
      completed: true,
      updatedAt: 18_000,
      attemptId: 1,
      seq: 1,
    }),
  });

  // User starts intentional replay (Attempt 2) at 0s then pauses at 6s
  const pReplayStart = writer.enqueue({
    userId: USER_A,
    source: 'live',
    snapshot: normalizeProgressSnapshot({
      scopeId: SCOPE_A,
      storyId: 's1',
      episodeId: 'ep-audio-v3',
      episodeNumber: 1,
      positionSec: 0,
      durationSec: 18,
      completed: false,
      updatedAt: 20_000,
      attemptId: 2,
      seq: 2,
      isReplay: true,
    }),
  });
  const pReplayPause = writer.enqueue({
    userId: USER_A,
    source: 'live',
    snapshot: normalizeProgressSnapshot({
      scopeId: SCOPE_A,
      storyId: 's1',
      episodeId: 'ep-audio-v3',
      episodeNumber: 1,
      positionSec: 6,
      durationSec: 18,
      completed: false,
      updatedAt: 26_000,
      attemptId: 2,
      seq: 3,
    }),
  });

  gate1.resolve();
  await Promise.all([pAttempt1, pReplayStart, pReplayPause]);

  const row = db.getRow(USER_A, 'ep-audio-v3');
  assert.ok(row);
  assert.equal(row.position_sec, 6);
  assert.equal(row.duration_sec, 18);
  assert.equal(row.completed, false);
  assert.equal(getResumeStartPosition(rowToHistory(row, 26_000)), 6);
});

test('Test F: late incomplete write after completion is rejected without overwriting DB', async () => {
  const db = createMockDb();
  const store = createMemoryPendingStore();
  const writer = new SerializedProgressWriter({
    pendingStore: store,
    sessionEpoch: 'sess-f',
    persist: async (userId, snapshot) => {
      db.upsert(userId, snapshot);
    },
  });

  await writer.enqueue({
    userId: USER_A,
    source: 'live',
    snapshot: normalizeProgressSnapshot({
      scopeId: SCOPE_A,
      storyId: 's1',
      episodeId: 'e1',
      episodeNumber: 1,
      positionSec: 18,
      durationSec: 18,
      completed: true,
      updatedAt: 18_000,
      attemptId: 1,
      seq: 5,
    }),
  });

  // Late incomplete write from same attempt (even with higher seq) is rejected
  const staleRes = await writer.enqueue({
    userId: USER_A,
    source: 'live',
    snapshot: normalizeProgressSnapshot({
      scopeId: SCOPE_A,
      storyId: 's1',
      episodeId: 'e1',
      episodeNumber: 1,
      positionSec: 18,
      durationSec: 18,
      completed: false,
      updatedAt: 18_500,
      attemptId: 1,
      seq: 6,
    }),
  });

  assert.equal(staleRes.status, 'rejected_stale');
  assert.equal(db.getRow(USER_A, 'e1')?.completed, true);
});

test('Test G: rejected in-flight write does not poison queue or overwrite newer completion', async () => {
  const db = createMockDb();
  const store = createMemoryPendingStore();
  const gate1 = createDeferred();
  let idx = 0;

  const writer = new SerializedProgressWriter({
    pendingStore: store,
    sessionEpoch: 'sess-g',
    persist: async (userId, snapshot) => {
      const myIdx = ++idx;
      if (myIdx === 1) {
        await gate1.promise;
        throw new Error('simulated network timeout');
      }
      db.upsert(userId, snapshot);
    },
  });

  const pFail = writer.enqueue({
    userId: USER_A,
    source: 'live',
    snapshot: normalizeProgressSnapshot({
      scopeId: SCOPE_A,
      storyId: 's1',
      episodeId: 'e1',
      episodeNumber: 1,
      positionSec: 12,
      durationSec: 18,
      completed: false,
      updatedAt: 12_000,
      attemptId: 1,
      seq: 1,
    }),
  });

  const pComplete = writer.enqueue({
    userId: USER_A,
    source: 'live',
    snapshot: normalizeProgressSnapshot({
      scopeId: SCOPE_A,
      storyId: 's1',
      episodeId: 'e1',
      episodeNumber: 1,
      positionSec: 18,
      durationSec: 18,
      completed: true,
      updatedAt: 18_000,
      attemptId: 1,
      seq: 2,
    }),
  });

  gate1.resolve();
  const [rFail, rComplete] = await Promise.all([pFail, pComplete]);

  assert.equal(rFail.ok, false);
  assert.equal(rFail.status, 'failed');
  assert.equal(rComplete.ok, true);
  assert.equal(rComplete.status, 'persisted');
  assert.equal(db.getRow(USER_A, 'e1')?.completed, true);
  // Pending queue must be empty (failed older write did NOT overwrite completion)
  assert.equal(store.read(SCOPE_A).length, 0);
});

test('Test H: failed completion stays in pending queue across reload and recovers on reconnect', async () => {
  const db = createMockDb();
  const store = createMemoryPendingStore();
  let offline = true;

  const writer1 = new SerializedProgressWriter({
    pendingStore: store,
    sessionEpoch: 'sess-h1',
    persist: async (userId, snapshot) => {
      if (offline) throw new Error('offline');
      db.upsert(userId, snapshot);
    },
  });

  const failRes = await writer1.enqueue({
    userId: USER_A,
    source: 'live',
    snapshot: normalizeProgressSnapshot({
      scopeId: SCOPE_A,
      storyId: 's1',
      episodeId: 'ep-audio-v3',
      episodeNumber: 1,
      positionSec: 18,
      durationSec: 18,
      completed: true,
      updatedAt: 18_000,
      attemptId: 1,
      seq: 1,
    }),
  });

  assert.equal(failRes.ok, false);
  assert.equal(store.read(SCOPE_A).length, 1);
  assert.equal(store.read(SCOPE_A)[0].completed, true);

  // Simulate reload hydration before reconnect
  const hydrated = mergeHydratedHistoryWithPending(
    SCOPE_A,
    [] as Array<ReturnType<typeof rowToHistory>>,
    store.read(SCOPE_A)
  );
  assert.equal(hydrated[0]?.completed, true);

  // Simulate reconnection with fresh writer instance
  offline = false;
  const writer2 = new SerializedProgressWriter({
    pendingStore: store,
    sessionEpoch: 'sess-h2',
    persist: async (userId, snapshot) => {
      db.upsert(userId, snapshot);
    },
  });

  await writer2.flushPending(SCOPE_A, USER_A);
  assert.equal(db.getRow(USER_A, 'ep-audio-v3')?.completed, true);
  assert.equal(store.read(SCOPE_A).length, 0);
});

test('Test I: stale offline record cannot overwrite live completion (both orders)', async () => {
  // Order 1: Live completion first, offline flush second
  {
    const db = createMockDb();
    const store = createMemoryPendingStore();
    store.write(SCOPE_A, [
      normalizeProgressSnapshot({
        scopeId: SCOPE_A,
        storyId: 's1',
        episodeId: 'e1',
        episodeNumber: 1,
        positionSec: 18,
        durationSec: 18,
        completed: false,
        updatedAt: 10_000,
        snapshotId: 'stale-1',
      }),
    ]);

    const writer = new SerializedProgressWriter({
      pendingStore: store,
      sessionEpoch: 'sess-i1',
      persist: async (userId, snapshot) => {
        db.upsert(userId, snapshot);
      },
    });

    await writer.enqueue({
      userId: USER_A,
      source: 'live',
      snapshot: normalizeProgressSnapshot({
        scopeId: SCOPE_A,
        storyId: 's1',
        episodeId: 'e1',
        episodeNumber: 1,
        positionSec: 18,
        durationSec: 18,
        completed: true,
        updatedAt: 20_000,
        attemptId: 1,
        seq: 1,
      }),
    });

    await writer.flushPending(SCOPE_A, USER_A);
    assert.equal(db.getRow(USER_A, 'e1')?.completed, true);
    assert.equal(store.read(SCOPE_A).length, 0);
  }

  // Order 2: Offline flush starts first and is in flight when live completion arrives
  {
    const db = createMockDb();
    const store = createMemoryPendingStore();
    const gate = createDeferred();
    let idx = 0;

    store.write(SCOPE_A, [
      normalizeProgressSnapshot({
        scopeId: SCOPE_A,
        storyId: 's1',
        episodeId: 'e1',
        episodeNumber: 1,
        positionSec: 18,
        durationSec: 18,
        completed: false,
        updatedAt: 10_000,
        snapshotId: 'stale-2',
      }),
    ]);

    const writer = new SerializedProgressWriter({
      pendingStore: store,
      sessionEpoch: 'sess-i2',
      persist: async (userId, snapshot) => {
        const myIdx = ++idx;
        if (myIdx === 1) await gate.promise;
        db.upsert(userId, snapshot);
      },
    });

    const pFlush = writer.flushPending(SCOPE_A, USER_A);
    const pLive = writer.enqueue({
      userId: USER_A,
      source: 'live',
      snapshot: normalizeProgressSnapshot({
        scopeId: SCOPE_A,
        storyId: 's1',
        episodeId: 'e1',
        episodeNumber: 1,
        positionSec: 18,
        durationSec: 18,
        completed: true,
        updatedAt: 20_000,
        attemptId: 1,
        seq: 1,
      }),
    });

    gate.resolve();
    await Promise.all([pFlush, pLive]);
    assert.equal(db.getRow(USER_A, 'e1')?.completed, true);
    assert.equal(store.read(SCOPE_A).length, 0);
  }
});

test('Test J: new pending records created during offline flush are never deleted by stale cleanup', async () => {
  const db = createMockDb();
  const store = createMemoryPendingStore();
  const gate = createDeferred();

  const oldEp1 = normalizeProgressSnapshot({
    scopeId: SCOPE_A,
    storyId: 's1',
    episodeId: 'e1',
    episodeNumber: 1,
    positionSec: 10,
    durationSec: 18,
    completed: false,
    updatedAt: 10_000,
    snapshotId: 'old-ep1',
  });
  store.write(SCOPE_A, [oldEp1]);

  const writer = new SerializedProgressWriter({
    pendingStore: store,
    sessionEpoch: 'sess-j',
    persist: async (userId, snapshot) => {
      await gate.promise;
      db.upsert(userId, snapshot);
    },
  });

  const pFlush = writer.flushPending(SCOPE_A, USER_A);

  // While flush is running, newer pending records appear for BOTH e1 and e2
  const newEp1 = normalizeProgressSnapshot({
    scopeId: SCOPE_A,
    storyId: 's1',
    episodeId: 'e1',
    episodeNumber: 1,
    positionSec: 18,
    durationSec: 18,
    completed: true,
    updatedAt: 18_000,
    snapshotId: 'new-ep1',
  });
  const newEp2 = normalizeProgressSnapshot({
    scopeId: SCOPE_A,
    storyId: 's1',
    episodeId: 'e2',
    episodeNumber: 2,
    positionSec: 9,
    durationSec: 30,
    completed: false,
    updatedAt: 19_000,
    snapshotId: 'new-ep2',
  });
  store.write(SCOPE_A, [newEp1, newEp2]);

  gate.resolve();
  await pFlush;

  const remaining = store.read(SCOPE_A);
  assert.equal(remaining.length, 2);
  assert.ok(remaining.some((r) => r.snapshotId === 'new-ep1'));
  assert.ok(remaining.some((r) => r.snapshotId === 'new-ep2'));
});

test('Test K: repeated online events use single-flight flush without duplicate DB dispatches', async () => {
  const db = createMockDb();
  const store = createMemoryPendingStore();
  const gate = createDeferred();

  store.write(SCOPE_A, [
    normalizeProgressSnapshot({
      scopeId: SCOPE_A,
      storyId: 's1',
      episodeId: 'e1',
      episodeNumber: 1,
      positionSec: 18,
      durationSec: 18,
      completed: true,
      updatedAt: 18_000,
      snapshotId: 'snap-k',
    }),
  ]);

  const writer = new SerializedProgressWriter({
    pendingStore: store,
    sessionEpoch: 'sess-k',
    persist: async (userId, snapshot) => {
      db.trackEnter(userId, snapshot);
      try {
        await gate.promise;
        db.upsert(userId, snapshot);
      } finally {
        db.trackExit(userId, snapshot);
      }
    },
  });

  const f1 = writer.flushPending(SCOPE_A, USER_A);
  const f2 = writer.flushPending(SCOPE_A, USER_A);
  const f3 = writer.flushPending(SCOPE_A, USER_A);
  assert.equal(f1, f2);
  assert.equal(f2, f3);

  gate.resolve();
  await Promise.all([f1, f2, f3]);
  assert.equal(db.dispatchLog.length, 1);
  assert.equal(store.read(SCOPE_A).length, 0);
});

test('Test L: account switch isolates in-flight writes and preserves original user pending queue', async () => {
  const db = createMockDb();
  const store = createMemoryPendingStore();
  const gateA = createDeferred();

  const writer = new SerializedProgressWriter({
    pendingStore: store,
    sessionEpoch: 'sess-l',
    persist: async (userId, snapshot) => {
      db.trackEnter(userId, snapshot);
      try {
        if (userId === USER_A) await gateA.promise;
        db.upsert(userId, snapshot);
      } finally {
        db.trackExit(userId, snapshot);
      }
    },
  });

  const pA1 = writer.enqueue({
    userId: USER_A,
    source: 'live',
    snapshot: normalizeProgressSnapshot({ scopeId: SCOPE_A, storyId: 's1', episodeId: 'e1', episodeNumber: 1, positionSec: 10, durationSec: 18, completed: false, updatedAt: 10_000, attemptId: 1, seq: 1 }),
  });
  const pA2Queued = writer.enqueue({
    userId: USER_A,
    source: 'live',
    snapshot: normalizeProgressSnapshot({ scopeId: SCOPE_A, storyId: 's1', episodeId: 'e1', episodeNumber: 1, positionSec: 18, durationSec: 18, completed: true, updatedAt: 18_000, attemptId: 1, seq: 2 }),
  });

  // Switch from User A to User B while User A's request is still in flight
  writer.invalidateScope(SCOPE_A);

  const pB = writer.enqueue({
    userId: USER_B,
    source: 'live',
    snapshot: normalizeProgressSnapshot({ scopeId: SCOPE_B, storyId: 's1', episodeId: 'e1', episodeNumber: 1, positionSec: 4, durationSec: 18, completed: false, updatedAt: 19_000, attemptId: 1, seq: 1 }),
  });
  await pB;
  assert.equal(db.getRow(USER_B, 'e1')?.position_sec, 4);

  gateA.resolve();
  const [resA1, resA2] = await Promise.all([pA1, pA2Queued]);

  assert.equal(resA1.ok, true);
  assert.equal(resA2.status, 'scope_invalidated');
  // User A's queued completion MUST still be safely preserved under SCOPE_A (never under SCOPE_B)
  assert.equal(store.read(SCOPE_A)[0]?.completed, true);
  assert.equal(store.read(SCOPE_B).length, 0);
  assert.equal(db.getRow(USER_B, 'e1')?.position_sec, 4);
  assert.equal(db.getRow(USER_B, 'e1')?.completed, false);
});

test('Test M: independent episodes do not block each other', async () => {
  const db = createMockDb();
  const store = createMemoryPendingStore();
  const gateEp1 = createDeferred();

  const writer = new SerializedProgressWriter({
    pendingStore: store,
    sessionEpoch: 'sess-m',
    persist: async (userId, snapshot) => {
      db.trackEnter(userId, snapshot);
      try {
        if (snapshot.episodeId === 'ep-1') await gateEp1.promise;
        db.upsert(userId, snapshot);
      } finally {
        db.trackExit(userId, snapshot);
      }
    },
  });

  const pEp1 = writer.enqueue({
    userId: USER_A,
    source: 'live',
    snapshot: normalizeProgressSnapshot({ scopeId: SCOPE_A, storyId: 's1', episodeId: 'ep-1', episodeNumber: 1, positionSec: 18, durationSec: 18, completed: true, updatedAt: 18_000, attemptId: 1, seq: 1 }),
  });
  const pEp2 = writer.enqueue({
    userId: USER_A,
    source: 'live',
    snapshot: normalizeProgressSnapshot({ scopeId: SCOPE_A, storyId: 's1', episodeId: 'ep-2', episodeNumber: 2, positionSec: 5, durationSec: 20, completed: false, updatedAt: 18_500, attemptId: 1, seq: 1 }),
  });

  // ep-2 completes BEFORE ep-1 even finishes!
  await pEp2;
  assert.equal(db.getRow(USER_A, 'ep-2')?.position_sec, 5);
  assert.equal(db.getRow(USER_A, 'ep-1'), undefined);

  gateEp1.resolve();
  await pEp1;
  assert.equal(db.getRow(USER_A, 'ep-1')?.completed, true);
});

test('Test N: reload while completion is waiting behind in-flight request recovers cleanly', async () => {
  const db = createMockDb();
  const store = createMemoryPendingStore();
  const neverEndingInFlight = createDeferred();

  const writerBeforeReload = new SerializedProgressWriter({
    pendingStore: store,
    sessionEpoch: 'sess-n1',
    persist: async (userId, snapshot) => {
      await neverEndingInFlight.promise;
      db.upsert(userId, snapshot);
    },
  });

  void writerBeforeReload.enqueue({
    userId: USER_A,
    source: 'live',
    snapshot: normalizeProgressSnapshot({ scopeId: SCOPE_A, storyId: 's1', episodeId: 'ep-audio-v3', episodeNumber: 1, positionSec: 18, durationSec: 18, completed: false, updatedAt: 18_000, attemptId: 1, seq: 1 }),
  });
  void writerBeforeReload.enqueue({
    userId: USER_A,
    source: 'live',
    snapshot: normalizeProgressSnapshot({ scopeId: SCOPE_A, storyId: 's1', episodeId: 'ep-audio-v3', episodeNumber: 1, positionSec: 18, durationSec: 18, completed: true, updatedAt: 18_050, attemptId: 1, seq: 2 }),
  });

  // Tab immediately reloads while completion is still queued behind unresolved write!
  assert.equal(store.read(SCOPE_A)[0]?.completed, true);

  const writerAfterReload = new SerializedProgressWriter({
    pendingStore: store,
    sessionEpoch: 'sess-n2',
    persist: async (userId, snapshot) => {
      db.upsert(userId, snapshot);
    },
  });

  await writerAfterReload.flushPending(SCOPE_A, USER_A);
  assert.equal(db.getRow(USER_A, 'ep-audio-v3')?.completed, true);
  assert.equal(store.read(SCOPE_A).length, 0);

  // Release hanging promise cleanly so test exits cleanly
  neverEndingInFlight.resolve();
});

test('Test O: equal timestamps and reloaded session sequence resets resolve safely', () => {
  const sameTs = 50_000;
  const oldPause = normalizeProgressSnapshot({
    scopeId: SCOPE_A,
    storyId: 's1',
    episodeId: 'e1',
    episodeNumber: 1,
    positionSec: 18,
    durationSec: 18,
    completed: false,
    updatedAt: sameTs,
    snapshotId: 'p-1',
    sessionEpoch: 'sess-old',
    seq: 99,
  });
  const completion = normalizeProgressSnapshot({
    scopeId: SCOPE_A,
    storyId: 's1',
    episodeId: 'e1',
    episodeNumber: 1,
    positionSec: 18,
    durationSec: 18,
    completed: true,
    updatedAt: sameTs,
    snapshotId: 'c-1',
    sessionEpoch: 'sess-new',
    seq: 1,
  });

  // Across sessions with equal timestamp, completed=true beats false even with lower seq (1 < 99)
  assert.equal(compareProgressFreshness(completion, oldPause), 1);
  assert.equal(compareProgressFreshness(oldPause, completion), -1);

  // Exact identity removal does not delete a different snapshot sharing the same timestamp
  const q = [completion];
  assert.equal(removePendingSnapshotByIdentity(q, oldPause).length, 1);
  assert.equal(removePendingSnapshotByIdentity(q, completion).length, 0);
  assert.equal(removePendingIfSuperseded(q, oldPause).length, 1);

  // Legacy record without sessionEpoch or snapshotId still upgrades cleanly
  const legacyPending = normalizeProgressSnapshot({
    scopeId: SCOPE_A,
    storyId: 's1',
    episodeId: 'e1',
    episodeNumber: 1,
    positionSec: 12,
    durationSec: 18,
    completed: false,
    updatedAt: 40_000,
  });
  const nextQueue = enqueuePendingProgress([legacyPending], completion);
  assert.equal(nextQueue.length, 1);
  assert.equal(nextQueue[0].snapshotId, 'c-1');
});

test('Test P: guest playback never triggers authenticated persistence', async () => {
  let called = 0;
  const store = createMemoryPendingStore();
  const writer = new SerializedProgressWriter({
    pendingStore: store,
    persist: async () => {
      called += 1;
    },
  });

  const res = await writer.enqueue({
    userId: 'guest',
    source: 'live',
    snapshot: normalizeProgressSnapshot({
      scopeId: buildProgressScopeId(null),
      storyId: 's1',
      episodeId: 'e1',
      episodeNumber: 1,
      positionSec: 10,
      durationSec: 20,
      completed: false,
    }),
  });

  assert.equal(res.ok, true);
  assert.equal(called, 0);
  assert.equal(store.data.size, 0);
});

test('Test Q: seek near end and invalid durations do not fabricate completion', () => {
  const coordinator = new PlaybackProgressCoordinator();
  coordinator.setScope(SCOPE_A);

  const seekNearEnd = coordinator.evaluate(
    normalizeProgressSnapshot({
      scopeId: SCOPE_A,
      storyId: 's1',
      episodeId: 'e1',
      episodeNumber: 1,
      positionSec: 17,
      durationSec: 18,
      completed: false,
      updatedAt: 17_000,
    }),
    'seek',
    17_000
  );
  assert.equal(seekNearEnd.effectiveCompleted, false);

  const badDurSnap = normalizeProgressSnapshot({
    scopeId: SCOPE_A,
    storyId: 's1',
    episodeId: 'e2',
    episodeNumber: 1,
    positionSec: 0,
    durationSec: Number.NaN,
    completed: false,
  });
  assert.equal(badDurSnap.durationSec, 1);
  assert.equal(badDurSnap.completed, false);
});

test('Test R: queue lanes release cleanly across many episodes with zero leaks', async () => {
  const db = createMockDb();
  const store = createMemoryPendingStore();
  const writer = new SerializedProgressWriter({
    pendingStore: store,
    sessionEpoch: 'sess-r',
    persist: async (userId, snapshot) => {
      db.upsert(userId, snapshot);
    },
  });

  await Promise.all(
    Array.from({ length: 80 }, (_, idx) =>
      writer.enqueue({
        userId: USER_A,
        source: 'live',
        snapshot: normalizeProgressSnapshot({
          scopeId: SCOPE_A,
          storyId: 's-many',
          episodeId: `ep-${idx}`,
          episodeNumber: idx + 1,
          positionSec: 18,
          durationSec: 18,
          completed: true,
          updatedAt: idx + 1,
          attemptId: 1,
          seq: idx + 1,
        }),
      })
    )
  );

  const metrics = writer.getMetrics();
  assert.equal(metrics.activeLanes, 0);
  assert.equal(metrics.activeInFlight, 0);
  assert.equal(metrics.succeeded, 80);
  assert.equal(writer.hasActiveWork(), false);
});

test('Test S: 600s continuous playback preserves 21 cloud write decisions and 21 DB dispatches', async () => {
  const coordinator = new PlaybackProgressCoordinator();
  coordinator.setScope(SCOPE_A);
  const db = createMockDb();
  const store = createMemoryPendingStore();
  const writer = new SerializedProgressWriter({
    pendingStore: store,
    sessionEpoch: 'sess-s',
    persist: async (userId, snapshot) => {
      db.upsert(userId, snapshot);
    },
  });

  let cloudDecisions = 0;
  for (let sec = 0; sec <= 600; sec += 5) {
    const nowMs = sec * 1_000;
    const snap = normalizeProgressSnapshot({
      scopeId: SCOPE_A,
      storyId: 'story-600',
      episodeId: 'ep-600',
      episodeNumber: 1,
      positionSec: sec,
      durationSec: 600,
      completed: false,
      updatedAt: nowMs,
      snapshotId: createProgressSnapshotId(),
    });
    const decision = coordinator.evaluate(snap, 'tick', nowMs);
    if (decision.syncCloud) {
      cloudDecisions += 1;
      await writer.enqueue({
        userId: USER_A,
        source: 'live',
        snapshot: { ...snap, attemptId: decision.attemptId, seq: coordinator.nextWriteSeq() },
      });
    }
  }

  assert.equal(CLOUD_PROGRESS_SYNC_INTERVAL_MS, 30_000);
  assert.equal(cloudDecisions, 21);
  assert.equal(writer.getMetrics().dispatched, 21);
  assert.equal(writer.getMetrics().succeeded, 21);
  assert.equal(store.read(SCOPE_A).length, 0);
});

test('Test T: production code routes all live and offline listening_history writes through SerializedProgressWriter', () => {
  const authSrc = fs.readFileSync(path.resolve('src/hooks/useAuthAndActivity.tsx'), 'utf8');
  const playerSrc = fs.readFileSync(path.resolve('src/hooks/useAudioPlayer.tsx'), 'utf8');

  // saveListeningProgress must only be invoked inside progressWriterRef's persist adapter
  const directMatches = authSrc.match(/saveListeningProgress\s*\(/g) ?? [];
  assert.equal(directMatches.length, 1, 'Only SerializedProgressWriter persist adapter should call saveListeningProgress');
  assert.match(authSrc, /progressWriterRef\.current\.flushPending/);
  assert.match(authSrc, /progressWriterRef\.current\.enqueue/);
  assert.match(authSrc, /progressWriterRef\.current\?\.invalidateScope/);
  assert.match(playerSrc, /isReplay:\s*reason === 'replay_start'/);
});
