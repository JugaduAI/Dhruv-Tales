import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildProgressScopeId,
  CLOUD_PROGRESS_SYNC_INTERVAL_MS,
  enqueuePendingProgress,
  getResumeStartPosition,
  isEntryInProgress,
  mergeHydratedHistoryWithPending,
  normalizeProgressSnapshot,
  PlaybackProgressCoordinator,
  PlaybackWriteTracker,
  resolveStoryContinueEntry,
  type PlaybackProgressSnapshot,
} from './progressSync';
import { AppCache } from '../cache/appCache';
import {
  parseCreatorStudioSummary,
  STUDIO_EPISODES_LIMIT,
  STUDIO_HISTORY_LIMIT,
  STUDIO_STORIES_LIMIT,
} from '../supabase/studioService';

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const SCOPE_A = buildProgressScopeId(USER_A);
const SCOPE_B = buildProgressScopeId(USER_B);

function makeHistoryRow(overrides: Partial<{
  id: string;
  userId: string;
  storyId: string;
  episodeId: string;
  episodeNumber: number;
  positionSec: number;
  durationSec: number;
  completed: boolean;
  updatedAt: number;
}> = {}) {
  return {
    id: overrides.id ?? `${USER_A}_${overrides.episodeId ?? 'ep-audio-v3'}`,
    userId: overrides.userId ?? USER_A,
    storyId: overrides.storyId ?? 'story-qa-1',
    episodeId: overrides.episodeId ?? 'ep-audio-v3',
    episodeNumber: overrides.episodeNumber ?? 1,
    positionSec: overrides.positionSec ?? 0,
    durationSec: overrides.durationSec ?? 18,
    completed: overrides.completed ?? false,
    updatedAt: overrides.updatedAt ?? 1_000,
  };
}

test('Test A: exact 18s audio completion survives close, pause, visibility_hidden, pagehide, and reload', () => {
  const coordinator = new PlaybackProgressCoordinator();
  coordinator.setScope(SCOPE_A);
  const tracker = new PlaybackWriteTracker();
  const cloudWrites: Array<{ pos: number; dur: number; completed: boolean; seq: number; attemptId: number }> = [];

  const emit = (
    posSec: number,
    durSec: number,
    completed: boolean,
    reason: Parameters<PlaybackProgressCoordinator['evaluate']>[1],
    nowMs: number
  ) => {
    const snap = normalizeProgressSnapshot({
      scopeId: SCOPE_A,
      storyId: 'story-qa-audio',
      episodeId: 'ep-audio-v3',
      episodeNumber: 1,
      positionSec: posSec,
      durationSec: durSec,
      completed,
      updatedAt: nowMs,
      attemptId: coordinator.getAttemptId('ep-audio-v3'),
    });
    const decision = coordinator.evaluate(snap, reason, nowMs);
    if (!decision.saveLocal && !decision.syncCloud) return decision;
    const seq = coordinator.nextWriteSeq();
    if (
      tracker.register({
        scopeId: SCOPE_A,
        episodeId: 'ep-audio-v3',
        attemptId: decision.attemptId,
        seq,
        updatedAt: nowMs,
        completed: decision.effectiveCompleted,
      }) &&
      decision.syncCloud
    ) {
      cloudWrites.push({
        pos: snap.positionSec,
        dur: snap.durationSec,
        completed: decision.effectiveCompleted,
        seq,
        attemptId: decision.attemptId,
      });
    }
    return decision;
  };

  // Normal ticks during 18s audio playback
  emit(0, 18, false, 'tick', 1_000);
  emit(5, 18, false, 'tick', 6_000);
  emit(10, 18, false, 'tick', 11_000);
  emit(15, 18, false, 'tick', 16_000);

  // Natural ended at 18/18
  const endedDecision = emit(18, 18, true, 'completed', 19_000);
  assert.equal(endedDecision.syncCloud, true);
  assert.equal(endedDecision.effectiveCompleted, true);
  assert.equal(coordinator.isEpisodeCompleted(SCOPE_A, 'ep-audio-v3'), true);

  // Subsequent passive lifecycle events attempting completed=false must ALL be blocked
  const closeDecision = emit(18, 18, false, 'close', 19_200);
  const pauseDecision = emit(18, 18, false, 'pause', 19_210);
  const visDecision = emit(18, 18, false, 'visibility_hidden', 19_500);
  const pagehideDecision = emit(18, 18, false, 'pagehide', 20_000);

  assert.equal(closeDecision.syncCloud, false);
  assert.equal(closeDecision.skippedReason, 'completed_protected');
  assert.equal(pauseDecision.syncCloud, false);
  assert.equal(visDecision.syncCloud, false);
  assert.equal(pagehideDecision.syncCloud, false);

  const finalWrite = cloudWrites[cloudWrites.length - 1];
  assert.deepEqual(
    { pos: finalWrite.pos, dur: finalWrite.dur, completed: finalWrite.completed },
    { pos: 18, dur: 18, completed: true }
  );
  // Only initial tick (0s) + completion (18s) synced to cloud
  assert.equal(cloudWrites.length, 2);

  // Simulate reload hydration from persisted row
  const hydrated = [makeHistoryRow({ storyId: 'story-qa-audio', episodeId: 'ep-audio-v3', positionSec: 18, durationSec: 18, completed: true, updatedAt: 19_000 })];
  assert.equal(resolveStoryContinueEntry(hydrated, 'story-qa-audio'), null);
  assert.equal(getResumeStartPosition(hydrated[0]), 0);
});

test('Test B: exact 24s video completion stays completed=true after close and reload', () => {
  const coordinator = new PlaybackProgressCoordinator();
  coordinator.setScope(SCOPE_A);
  const snapEnd = normalizeProgressSnapshot({
    scopeId: SCOPE_A,
    storyId: 'story-qa-video',
    episodeId: 'ep-video-v3',
    episodeNumber: 1,
    positionSec: 24,
    durationSec: 24,
    completed: true,
    updatedAt: 25_000,
    attemptId: coordinator.getAttemptId('ep-video-v3'),
  });
  const endDec = coordinator.evaluate(snapEnd, 'completed', 25_000);
  assert.equal(endDec.syncCloud, true);
  assert.equal(endDec.effectiveCompleted, true);

  // Close, pause, repeated ended, background, pagehide
  for (const [reason, completed, ts] of [
    ['close', false, 25_100],
    ['pause', false, 25_110],
    ['completed', true, 25_120],
    ['visibility_hidden', false, 25_200],
    ['pagehide', false, 25_300],
  ] as const) {
    const dec = coordinator.evaluate(
      normalizeProgressSnapshot({
        scopeId: SCOPE_A,
        storyId: 'story-qa-video',
        episodeId: 'ep-video-v3',
        episodeNumber: 1,
        positionSec: 24,
        durationSec: 24,
        completed,
        updatedAt: ts,
        attemptId: coordinator.getAttemptId('ep-video-v3'),
      }),
      reason,
      ts
    );
    assert.equal(dec.syncCloud, false, `Expected no redundant cloud write on ${reason}`);
    assert.equal(dec.effectiveCompleted, true);
  }

  const hydrated = [
    makeHistoryRow({
      storyId: 'story-qa-video',
      episodeId: 'ep-video-v3',
      positionSec: 24,
      durationSec: 24,
      completed: true,
      updatedAt: 25_000,
    }),
  ];
  assert.equal(resolveStoryContinueEntry(hydrated, 'story-qa-video'), null);
  assert.equal(isEntryInProgress(hydrated[0]), false);
});

test('Test C: incomplete 24s video paused at 7s remains unfinished and resumes at 7s', () => {
  const coordinator = new PlaybackProgressCoordinator();
  coordinator.setScope(SCOPE_A);

  const pauseDec = coordinator.evaluate(
    normalizeProgressSnapshot({
      scopeId: SCOPE_A,
      storyId: 'story-qa-video',
      episodeId: 'ep-video-v3',
      episodeNumber: 1,
      positionSec: 7,
      durationSec: 24,
      completed: false,
      updatedAt: 8_000,
    }),
    'pause',
    8_000
  );
  assert.equal(pauseDec.syncCloud, true);
  assert.equal(pauseDec.effectiveCompleted, false);

  const hydrated = [
    makeHistoryRow({
      storyId: 'story-qa-video',
      episodeId: 'ep-video-v3',
      positionSec: 7,
      durationSec: 24,
      completed: false,
      updatedAt: 8_000,
    }),
  ];
  assert.ok(resolveStoryContinueEntry(hydrated, 'story-qa-video'));
  assert.equal(getResumeStartPosition(hydrated[0]), 7);
});

test('Test D: reversed async write ordering cannot overwrite completion with delayed incomplete write', () => {
  const tracker = new PlaybackWriteTracker();

  // Completion write (seq=5) registers first, delayed pause write (seq=4) arrives later
  assert.equal(
    tracker.register({
      scopeId: SCOPE_A,
      episodeId: 'ep-audio-v3',
      attemptId: 1,
      seq: 5,
      updatedAt: 19_000,
      completed: true,
    }),
    true
  );

  // Delayed incomplete write with older seq is rejected
  assert.equal(
    tracker.register({
      scopeId: SCOPE_A,
      episodeId: 'ep-audio-v3',
      attemptId: 1,
      seq: 4,
      updatedAt: 19_500,
      completed: false,
    }),
    false
  );
  assert.equal(tracker.isLatest({ scopeId: SCOPE_A, episodeId: 'ep-audio-v3', attemptId: 1, seq: 4 }), false);
  assert.equal(tracker.isLatest({ scopeId: SCOPE_A, episodeId: 'ep-audio-v3', attemptId: 1, seq: 5 }), true);

  // Same attemptId + same seq cannot downgrade completed -> false
  assert.equal(
    tracker.register({
      scopeId: SCOPE_A,
      episodeId: 'ep-audio-v3',
      attemptId: 1,
      seq: 5,
      updatedAt: 19_600,
      completed: false,
    }),
    false
  );
});

test('Test E: intentional replay starts a new attempt at 0s and rejects stale completion from prior attempt', () => {
  const coordinator = new PlaybackProgressCoordinator();
  coordinator.setScope(SCOPE_A);
  const tracker = new PlaybackWriteTracker();

  // Attempt 1 completes at 18/18
  coordinator.seedEpisodeCompleted(SCOPE_A, 'ep-audio-v3', 18, 19_000);
  tracker.register({
    scopeId: SCOPE_A,
    episodeId: 'ep-audio-v3',
    attemptId: 1,
    seq: 1,
    updatedAt: 19_000,
    completed: true,
  });
  assert.equal(coordinator.isEpisodeCompleted(SCOPE_A, 'ep-audio-v3'), true);

  // User clicks Replay -> explicit replay_start establishes Attempt 2 at 0s
  const replayDec = coordinator.evaluate(
    normalizeProgressSnapshot({
      scopeId: SCOPE_A,
      storyId: 'story-qa-audio',
      episodeId: 'ep-audio-v3',
      episodeNumber: 1,
      positionSec: 0,
      durationSec: 18,
      completed: false,
      updatedAt: 50_000,
    }),
    'replay_start',
    50_000
  );
  assert.equal(replayDec.syncCloud, true);
  assert.equal(replayDec.effectiveCompleted, false);
  assert.equal(replayDec.attemptId, 2);
  assert.equal(coordinator.isEpisodeCompleted(SCOPE_A, 'ep-audio-v3'), false);

  tracker.register({
    scopeId: SCOPE_A,
    episodeId: 'ep-audio-v3',
    attemptId: replayDec.attemptId,
    seq: 2,
    updatedAt: 50_000,
    completed: false,
  });

  // Stale Attempt 1 completion arriving late MUST be rejected by both coordinator & tracker
  const staleDec = coordinator.evaluate(
    normalizeProgressSnapshot({
      scopeId: SCOPE_A,
      storyId: 'story-qa-audio',
      episodeId: 'ep-audio-v3',
      episodeNumber: 1,
      positionSec: 18,
      durationSec: 18,
      completed: true,
      updatedAt: 50_100,
      attemptId: 1,
    }),
    'completed',
    50_100
  );
  assert.equal(staleDec.syncCloud, false);
  assert.equal(
    tracker.register({
      scopeId: SCOPE_A,
      episodeId: 'ep-audio-v3',
      attemptId: 1,
      seq: 99,
      updatedAt: 50_100,
      completed: true,
    }),
    false
  );

  // Intentional pause at 7s inside Attempt 2 succeeds and persists incomplete progress
  const replayPause = coordinator.evaluate(
    normalizeProgressSnapshot({
      scopeId: SCOPE_A,
      storyId: 'story-qa-audio',
      episodeId: 'ep-audio-v3',
      episodeNumber: 1,
      positionSec: 7,
      durationSec: 18,
      completed: false,
      updatedAt: 57_000,
      attemptId: 2,
    }),
    'pause',
    57_000
  );
  assert.equal(replayPause.syncCloud, true);
  assert.equal(replayPause.effectiveCompleted, false);
});

test('Test F1: seek near end does not falsely complete; account switch isolates state', () => {
  const coordinator = new PlaybackProgressCoordinator();
  coordinator.setScope(SCOPE_A);

  const seekDec = coordinator.evaluate(
    normalizeProgressSnapshot({
      scopeId: SCOPE_A,
      storyId: 's1',
      episodeId: 'e1',
      episodeNumber: 1,
      positionSec: 17,
      durationSec: 18,
      completed: false,
      updatedAt: 10_000,
    }),
    'seek',
    10_000
  );
  assert.equal(seekDec.effectiveCompleted, false);
  assert.equal(coordinator.isEpisodeCompleted(SCOPE_A, 'e1'), false);

  // Account A completes e1, then switches to Account B -> B must NOT inherit A's completion
  coordinator.evaluate(
    normalizeProgressSnapshot({
      scopeId: SCOPE_A,
      storyId: 's1',
      episodeId: 'e1',
      episodeNumber: 1,
      positionSec: 18,
      durationSec: 18,
      completed: true,
      updatedAt: 11_000,
    }),
    'completed',
    11_000
  );
  assert.equal(coordinator.isEpisodeCompleted(SCOPE_A, 'e1'), true);
  coordinator.setScope(SCOPE_B);
  assert.equal(coordinator.isEpisodeCompleted(SCOPE_B, 'e1'), false);
});

test('Test F2: offline pending queue merges safely on reload without cross-account leakage', () => {
  const remoteHistory = [
    makeHistoryRow({
      storyId: 's1',
      episodeId: 'ep-audio-v3',
      positionSec: 15,
      durationSec: 18,
      completed: false,
      updatedAt: 15_000,
    }),
  ];
  const pendingA: PlaybackProgressSnapshot = normalizeProgressSnapshot({
    scopeId: SCOPE_A,
    storyId: 's1',
    episodeId: 'ep-audio-v3',
    episodeNumber: 1,
    positionSec: 18,
    durationSec: 18,
    completed: true,
    updatedAt: 19_000,
    attemptId: 1,
  });
  const pendingB: PlaybackProgressSnapshot = normalizeProgressSnapshot({
    scopeId: SCOPE_B,
    storyId: 's1',
    episodeId: 'ep-audio-v3',
    episodeNumber: 1,
    positionSec: 3,
    durationSec: 18,
    completed: false,
    updatedAt: 99_000,
    attemptId: 1,
  });

  const queue = enqueuePendingProgress(enqueuePendingProgress([], pendingA), pendingB);
  const mergedA = mergeHydratedHistoryWithPending(SCOPE_A, remoteHistory, queue);
  assert.equal(mergedA.length, 1);
  assert.equal(mergedA[0].completed, true);
  assert.equal(mergedA[0].positionSec, 18);
  assert.equal(resolveStoryContinueEntry(mergedA, 's1'), null);
});

test('Test F3: 600s continuous playback keeps Phase 4 efficiency at 21 cloud write decisions', () => {
  const coordinator = new PlaybackProgressCoordinator();
  coordinator.setScope(SCOPE_A);
  let cloudCount = 0;

  for (let sec = 0; sec <= 600; sec += 5) {
    const decision = coordinator.evaluate(
      normalizeProgressSnapshot({
        scopeId: SCOPE_A,
        storyId: 'story-long',
        episodeId: 'ep-long',
        episodeNumber: 1,
        positionSec: sec,
        durationSec: 600,
        completed: false,
        updatedAt: sec * 1_000,
      }),
      'tick',
      sec * 1_000
    );
    if (decision.syncCloud) cloudCount += 1;
  }

  assert.equal(CLOUD_PROGRESS_SYNC_INTERVAL_MS, 30_000);
  assert.equal(cloudCount, 21);
});

test('Test F4: AppCache accurately records cold misses, repeated hits, and coalesced requests', async () => {
  const cache = new AppCache(50);

  // Cold single-pass of 9 distinct public catalog keys (matching Home -> Wallet -> Admin)
  await Promise.all(
    Array.from({ length: 9 }, (_, i) => cache.getOrLoad(`catalog:key:${i}`, 60_000, async () => i))
  );
  const afterCold = cache.getStats();
  assert.equal(afterCold.size, 9);
  assert.equal(afterCold.misses, 9);
  assert.equal(afterCold.hits, 0);
  assert.equal(afterCold.coalesced, 0);

  // Repeated reads produce hits
  await cache.getOrLoad('catalog:key:0', 60_000, async () => 999);
  await cache.getOrLoad('catalog:key:1', 60_000, async () => 999);
  const afterHits = cache.getStats();
  assert.equal(afterHits.hits, 2);

  // Concurrent reads for a new key coalesce into a single loader execution
  let calls = 0;
  const loader = async () => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 10));
    return 'shared';
  };
  const [a, b, c] = await Promise.all([
    cache.getOrLoad('catalog:shared', 60_000, loader),
    cache.getOrLoad('catalog:shared', 60_000, loader),
    cache.getOrLoad('catalog:shared', 60_000, loader),
  ]);
  assert.deepEqual([a, b, c], ['shared', 'shared', 'shared']);
  assert.equal(calls, 1);
  assert.equal(cache.getStats().coalesced, 2);
});

test('Test F5: parseCreatorStudioSummary validates RPC shape strictly and exposes no storage quota', () => {
  const valid = parseCreatorStudioSummary({
    scopeOwnerUid: USER_A,
    totalStories: 640,
    publishedStories: 510,
    draftStories: 100,
    archivedStories: 30,
    totalEpisodes: 2450,
    totalPlays: 98_420,
    uniqueListeners: 12_300,
    completedListens: 45_678,
  });
  assert.ok(valid);
  assert.equal(valid.totalStories, 640);
  assert.equal(valid.totalEpisodes, 2450);
  assert.equal('storageLimitBytes' in valid, false);
  assert.equal('storageUsedBytes' in valid, false);

  // Malformed or partial payloads return null (no fabricated zeros)
  assert.equal(parseCreatorStudioSummary(null), null);
  assert.equal(parseCreatorStudioSummary({ totalStories: 5 }), null);
  assert.equal(
    parseCreatorStudioSummary({
      totalStories: -1,
      publishedStories: 0,
      draftStories: 0,
      archivedStories: 0,
      totalEpisodes: 0,
      totalPlays: 0,
      uniqueListeners: 0,
      completedListens: 0,
    }),
    null
  );

  // Confirm bounded workspace limits
  assert.equal(STUDIO_STORIES_LIMIT, 500);
  assert.equal(STUDIO_EPISODES_LIMIT, 2000);
  assert.equal(STUDIO_HISTORY_LIMIT, 500);
});

test('Test F6: large history dataset (>1000 rows) resolves continue-listening accurately', () => {
  const largeHistory = Array.from({ length: 1_250 }, (_, idx) => {
    const storyIdx = idx % 550;
    return makeHistoryRow({
      id: `h-${idx}`,
      storyId: `story-${storyIdx}`,
      episodeId: `ep-${idx}`,
      episodeNumber: (idx % 5) + 1,
      positionSec: idx % 2 === 0 ? 18 : 7,
      durationSec: 18,
      completed: idx % 2 === 0,
      updatedAt: idx + 1,
    });
  });

  // Latest entry for story-0 is idx=1100 (even -> completed=true)
  assert.equal(resolveStoryContinueEntry(largeHistory, 'story-0'), null);
  // Latest entry for story-1 is idx=1101 (odd -> incomplete at 7s)
  const entry = resolveStoryContinueEntry(largeHistory, 'story-1');
  assert.ok(entry);
  assert.equal(entry.episodeId, 'ep-1101');
  assert.equal(entry.positionSec, 7);
});

test('Test F7: Phase 3.7.2 durationProbe.ts regression guard (no crossOrigin=anonymous)', () => {
  const src = fs.readFileSync(path.resolve('src/services/media/durationProbe.ts'), 'utf8');
  const activeLines = src
    .split('\n')
    .filter((line) => !line.trim().startsWith('//') && !line.trim().startsWith('*'));
  assert.equal(
    activeLines.some((line) => /crossOrigin\s*=\s*['"]anonymous['"]/.test(line)),
    false
  );
});

test('Test F8: universalEdgeHandler reuses sessionRow from verifySupabaseJwtEdge', () => {
  const src = fs.readFileSync(path.resolve('api/_lib/universalEdgeHandler.ts'), 'utf8');
  assert.match(src, /sessionRow:\s*DbRow\s*\|\s*null/);
  assert.match(src, /const existingSession = authCheck\.sessionRow \?\? null/);
  assert.match(src, /const existing = authCheck\.sessionRow \?\? null/);
});
