import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildProgressScopeId,
  CLOUD_PROGRESS_SYNC_INTERVAL_MS,
  enqueuePendingProgress,
  LOCAL_PROGRESS_SAVE_INTERVAL_MS,
  MAX_PENDING_PROGRESS_QUEUE,
  normalizeProgressSnapshot,
  PlaybackProgressCoordinator,
  resolvePlaybackProgressConflict,
  type PlaybackProgressSnapshot,
} from './progressSync.ts';

test('Hybrid sync intervals match 5s local / 30s cloud targets', () => {
  assert.equal(LOCAL_PROGRESS_SAVE_INTERVAL_MS, 5_000);
  assert.equal(CLOUD_PROGRESS_SYNC_INTERVAL_MS, 30_000);
});

test('PlaybackProgressCoordinator throttles local to 5s, cloud to 30s, and flushes meaningful events immediately', () => {
  const coord = new PlaybackProgressCoordinator();
  const base = {
    scopeId: buildProgressScopeId('uid-1'),
    storyId: 's1',
    episodeId: 'ep1',
    episodeNumber: 1,
    durationSec: 600,
  };

  // t=0: first tick saves local & syncs cloud
  const d0 = coord.evaluate(normalizeProgressSnapshot({ ...base, positionSec: 5 }), 'tick', 10_000);
  assert.equal(d0.saveLocal, true);
  assert.equal(d0.syncCloud, true);

  // t=5s: saves local only, skips cloud
  const d5 = coord.evaluate(normalizeProgressSnapshot({ ...base, positionSec: 10 }), 'tick', 15_000);
  assert.equal(d5.saveLocal, true);
  assert.equal(d5.syncCloud, false);

  // t=12s: pause flushes cloud immediately
  const dp = coord.evaluate(normalizeProgressSnapshot({ ...base, positionSec: 17 }), 'pause', 22_000);
  assert.equal(dp.saveLocal, true);
  assert.equal(dp.syncCloud, true);

  // Duplicate identical snapshot right after pause is skipped
  const dup = coord.evaluate(normalizeProgressSnapshot({ ...base, positionSec: 17 }), 'pause', 22_100);
  assert.equal(dup.saveLocal, false);
  assert.equal(dup.syncCloud, false);

  // t=30s+ later: next tick triggers cloud sync again
  const d30 = coord.evaluate(normalizeProgressSnapshot({ ...base, positionSec: 50 }), 'tick', 53_000);
  assert.equal(d30.saveLocal, true);
  assert.equal(d30.syncCloud, true);
});

test('Guest scope never triggers Supabase cloud sync', () => {
  const coord = new PlaybackProgressCoordinator();
  const snap = normalizeProgressSnapshot({
    scopeId: buildProgressScopeId(null),
    storyId: 's1',
    episodeId: 'ep1',
    episodeNumber: 1,
    positionSec: 120,
    durationSec: 600,
  });
  const d = coord.evaluate(snap, 'pause', 1_000);
  assert.equal(d.saveLocal, true);
  assert.equal(d.syncCloud, false);
});

test('Conflict resolution respects intentional rewinding (newer timestamp wins, NOT max position)', () => {
  const remoteOlder = normalizeProgressSnapshot({
    scopeId: 'user:u1',
    storyId: 's1',
    episodeId: 'ep1',
    episodeNumber: 1,
    positionSec: 320,
    durationSec: 600,
    updatedAt: 1000,
  });
  const localRewoundNewer = normalizeProgressSnapshot({
    scopeId: 'user:u1',
    storyId: 's1',
    episodeId: 'ep1',
    episodeNumber: 1,
    positionSec: 45,
    durationSec: 600,
    updatedAt: 2000,
  });

  const resolved = resolvePlaybackProgressConflict(localRewoundNewer, remoteOlder);
  assert.equal(resolved.source, 'local');
  assert.equal(resolved.winner.positionSec, 45);
});

test('Conflict resolution strictly isolates mismatched accounts', () => {
  const userALocal = normalizeProgressSnapshot({
    scopeId: 'user:a',
    storyId: 's1',
    episodeId: 'ep1',
    episodeNumber: 1,
    positionSec: 500,
    durationSec: 600,
    updatedAt: 9999,
  });
  const userBRemote = normalizeProgressSnapshot({
    scopeId: 'user:b',
    storyId: 's1',
    episodeId: 'ep1',
    episodeNumber: 1,
    positionSec: 20,
    durationSec: 600,
    updatedAt: 1000,
  });

  const resolved = resolvePlaybackProgressConflict(userALocal, userBRemote);
  assert.equal(resolved.source, 'remote');
  assert.equal(resolved.reason, 'account_mismatch_keep_remote');
  assert.equal(resolved.winner.positionSec, 20);
});

test('Offline pending queue deduplicates per episode and enforces bounded size', () => {
  let queue: PlaybackProgressSnapshot[] = [];
  for (let i = 1; i <= MAX_PENDING_PROGRESS_QUEUE + 15; i++) {
    queue = enqueuePendingProgress(
      queue,
      normalizeProgressSnapshot({
        scopeId: 'user:u1',
        storyId: 's1',
        episodeId: `ep-${i}`,
        episodeNumber: i,
        positionSec: i,
        durationSec: 600,
        updatedAt: i * 100,
      })
    );
  }
  assert.equal(queue.length, MAX_PENDING_PROGRESS_QUEUE);

  // Updating an existing episode replaces in place rather than duplicating
  const updated = enqueuePendingProgress(
    queue,
    normalizeProgressSnapshot({
      scopeId: 'user:u1',
      storyId: 's1',
      episodeId: queue[0].episodeId,
      episodeNumber: queue[0].episodeNumber,
      positionSec: 250,
      durationSec: 600,
      updatedAt: 999_999,
    })
  );
  assert.equal(updated.length, MAX_PENDING_PROGRESS_QUEUE);
});

test('Stale write sequence guard rejects older completions', () => {
  const coord = new PlaybackProgressCoordinator();
  const s1 = coord.nextWriteSeq();
  const s2 = coord.nextWriteSeq();
  assert.equal(coord.markWriteCompleted(s2), true);
  assert.equal(coord.markWriteCompleted(s1), false);
});
