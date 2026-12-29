import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AppCache,
  clearPrivateCacheForUser,
  getPrivateCache,
  invalidateCatalogCaches,
  publicAppCache,
} from '../cache/appCache';
import {
  parseAdminCountQueryResults,
  resolveAdminSummaryCounts,
  type AdminDashboardCounts,
} from './adminService';
import {
  cacheEpisodeRecord,
  fetchEpisodesByIdsWithCache,
  loadEpisodeByIdWithCache,
} from './catalogService';
import type { Episode } from '../../types';

const ISO_TS = '2026-12-29T03:45:00.000Z';

function makeEpisode(
  overrides: Partial<Episode> & { id: string; storyId: string; episodeNumber: number }
): Episode {
  return {
    id: overrides.id,
    storyId: overrides.storyId,
    creatorOwnerUid: overrides.creatorOwnerUid ?? 'uid-1',
    episodeNumber: overrides.episodeNumber,
    title: overrides.title ?? `Episode ${overrides.episodeNumber}`,
    titleHi: overrides.titleHi ?? `एपिसोड ${overrides.episodeNumber}`,
    description: overrides.description ?? 'Description',
    descriptionHi: overrides.descriptionHi ?? 'विवरण',
    durationSec: overrides.durationSec ?? 240,
    priceCoins: overrides.priceCoins ?? 0,
    mediaRef: overrides.mediaRef ?? {
      provider: 's3',
      id: `audio/${overrides.id}.mp3`,
      type: 'audio',
    },
    isEnding: overrides.isEnding ?? false,
    isDeleted: overrides.isDeleted ?? false,
    publishedAt: overrides.publishedAt ?? ISO_TS,
    createdAt: overrides.createdAt ?? ISO_TS,
  };
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Phase 2.3 — Bidirectional episode request deduplication', () => {
  it('deduplicates batch -> single (reverse order) with only ONE loader executing', async () => {
    const cache = new AppCache(50);
    const ep1 = makeEpisode({ id: 'ep-rev-1', storyId: 'story-rev', episodeNumber: 1 });
    const ep2 = makeEpisode({ id: 'ep-rev-2', storyId: 'story-rev', episodeNumber: 2 });

    const gate = createDeferred<Episode[]>();
    let batchCalls = 0;
    let singleCalls = 0;

    // Start batch FIRST
    const pBatch = fetchEpisodesByIdsWithCache(
      [ep1.id, ep2.id],
      async () => {
        batchCalls += 1;
        return gate.promise;
      },
      { cache }
    );

    // Per-episode in-flight promise must exist immediately
    assert.ok(cache.getInFlight(`catalog:episode:${ep1.id}`));
    assert.ok(cache.getInFlight(`catalog:episode:${ep2.id}`));

    // Start single request for ep1 BEFORE batch finishes
    const pSingle = loadEpisodeByIdWithCache(
      ep1.id,
      async () => {
        singleCalls += 1;
        return ep1;
      },
      { cache }
    );

    gate.resolve([ep1, ep2]);

    const [batchRes, singleRes] = await Promise.all([pBatch, pSingle]);
    assert.equal(batchCalls, 1);
    assert.equal(singleCalls, 0);
    assert.equal(singleRes?.id, ep1.id);
    assert.deepEqual(
      batchRes.map((e) => e.id).sort(),
      [ep1.id, ep2.id]
    );
    assert.equal(cache.getStats().inFlight, 0);
    assert.equal(cache.get<Episode>(`catalog:episode:${ep1.storyId}:num:1`)?.id, ep1.id);
  });

  it('deduplicates single -> batch order with batch requesting only missing IDs', async () => {
    const cache = new AppCache(50);
    const ep1 = makeEpisode({ id: 'ep-fwd-1', storyId: 'story-fwd', episodeNumber: 1 });
    const ep2 = makeEpisode({ id: 'ep-fwd-2', storyId: 'story-fwd', episodeNumber: 2 });

    const gate = createDeferred<Episode | null>();
    let singleCalls = 0;
    const batchChunks: string[][] = [];

    const pSingle = loadEpisodeByIdWithCache(
      ep1.id,
      async () => {
        singleCalls += 1;
        return gate.promise;
      },
      { cache }
    );

    const pBatch = fetchEpisodesByIdsWithCache(
      [ep1.id, ep2.id],
      async (chunk) => {
        batchChunks.push(chunk);
        return [ep2];
      },
      { cache }
    );

    gate.resolve(ep1);

    const [singleRes, batchRes] = await Promise.all([pSingle, pBatch]);
    assert.equal(singleCalls, 1);
    assert.deepEqual(batchChunks, [[ep2.id]]);
    assert.equal(singleRes?.id, ep1.id);
    assert.deepEqual(
      batchRes.map((e) => e.id).sort(),
      [ep1.id, ep2.id]
    );
    assert.equal(cache.getStats().inFlight, 0);
  });

  it('deduplicates overlapping batches and identical concurrent batches', async () => {
    const cache = new AppCache(50);
    const ep1 = makeEpisode({ id: 'ep-o-1', storyId: 'story-o', episodeNumber: 1 });
    const ep2 = makeEpisode({ id: 'ep-o-2', storyId: 'story-o', episodeNumber: 2 });
    const ep3 = makeEpisode({ id: 'ep-o-3', storyId: 'story-o', episodeNumber: 3 });

    const gate1 = createDeferred<Episode[]>();
    const gate2 = createDeferred<Episode[]>();
    const chunks: string[][] = [];

    const pBatch1 = fetchEpisodesByIdsWithCache(
      [ep1.id, ep2.id],
      async (chunk) => {
        chunks.push(chunk);
        return gate1.promise;
      },
      { cache }
    );

    // Identical concurrent batch — must trigger ZERO extra loader calls
    const pBatch1Dup = fetchEpisodesByIdsWithCache(
      [ep2.id, ep1.id],
      async (chunk) => {
        chunks.push(chunk);
        return [];
      },
      { cache }
    );

    // Overlapping batch — must request ONLY ep3
    const pBatch2 = fetchEpisodesByIdsWithCache(
      [ep2.id, ep3.id],
      async (chunk) => {
        chunks.push(chunk);
        return gate2.promise;
      },
      { cache }
    );

    gate1.resolve([ep1, ep2]);
    gate2.resolve([ep3]);

    const [r1, r1Dup, r2] = await Promise.all([pBatch1, pBatch1Dup, pBatch2]);
    assert.deepEqual(chunks, [[ep1.id, ep2.id], [ep3.id]]);
    assert.deepEqual(r1.map((e) => e.id).sort(), [ep1.id, ep2.id]);
    assert.deepEqual(r1Dup.map((e) => e.id).sort(), [ep1.id, ep2.id]);
    assert.deepEqual(r2.map((e) => e.id).sort(), [ep2.id, ep3.id]);
    assert.equal(cache.getStats().inFlight, 0);
  });

  it('cleans up in-flight promises on batch failure and allows clean retry (plus shared single)', async () => {
    const cache = new AppCache(50);
    const ep1 = makeEpisode({ id: 'ep-err-1', storyId: 'story-err', episodeNumber: 1 });
    const ep2 = makeEpisode({ id: 'ep-err-2', storyId: 'story-err', episodeNumber: 2 });

    const gate = createDeferred<Episode[]>();
    const pBatch = fetchEpisodesByIdsWithCache(
      [ep1.id, ep2.id],
      async () => gate.promise,
      { cache }
    );
    const pSingle = loadEpisodeByIdWithCache(
      ep1.id,
      async () => {
        throw new Error('should reuse failing batch promise');
      },
      { cache }
    );

    gate.reject(new Error('Network timeout'));

    await assert.rejects(pBatch, /Network timeout/);
    await assert.rejects(pSingle, /Network timeout/);

    // Promises cleaned up, nothing poisoned in cache
    assert.equal(cache.getStats().inFlight, 0);
    assert.equal(cache.get(`catalog:episode:${ep1.id}`), undefined);
    assert.equal(cache.get(`catalog:episode:${ep2.id}`), undefined);

    // Retry succeeds cleanly
    const retried = await loadEpisodeByIdWithCache(ep1.id, async () => ep1, { cache });
    assert.equal(retried?.id, ep1.id);
    assert.equal(cache.get<Episode>(`catalog:episode:${ep1.id}`)?.id, ep1.id);
  });

  it('handles missing episodes and deleted episodes without caching null or tombstones', async () => {
    const cache = new AppCache(50);
    const ep1 = makeEpisode({ id: 'ep-m-1', storyId: 'story-m', episodeNumber: 1 });
    const deleted = makeEpisode({
      id: 'ep-m-del',
      storyId: 'story-m',
      episodeNumber: 2,
      isDeleted: true,
    });

    const first = await fetchEpisodesByIdsWithCache(
      [ep1.id, deleted.id, 'ep-missing'],
      async () => [ep1, deleted],
      { cache }
    );
    assert.deepEqual(first.map((e) => e.id), [ep1.id]);
    assert.equal(cache.get(`catalog:episode:${deleted.id}`), undefined);
    assert.equal(cache.get('catalog:episode:ep-missing'), undefined);
    assert.equal(cache.getStats().inFlight, 0);

    // Retry for previously missing episode succeeds once created
    const created = makeEpisode({ id: 'ep-missing', storyId: 'story-m', episodeNumber: 3 });
    const second = await loadEpisodeByIdWithCache('ep-missing', async () => created, { cache });
    assert.equal(second?.id, 'ep-missing');
  });

  it('prevents invalidated mid-flight requests and superseded promises from poisoning cache', async () => {
    const cache = new AppCache(50);
    const staleEp = makeEpisode({
      id: 'ep-stale',
      storyId: 'story-inv',
      episodeNumber: 1,
      title: 'Old Title',
    });
    const freshEp = makeEpisode({
      id: 'ep-stale',
      storyId: 'story-inv',
      episodeNumber: 1,
      title: 'New Title',
    });
    const siblingEp = makeEpisode({
      id: 'ep-sibling',
      storyId: 'story-inv',
      episodeNumber: 2,
    });

    // Mid-flight invalidation test
    const batchGate = createDeferred<Episode[]>();
    const pBatch = fetchEpisodesByIdsWithCache(
      [staleEp.id, siblingEp.id],
      async () => batchGate.promise,
      { cache }
    );

    cache.invalidate(`catalog:episode:${staleEp.id}`);
    batchGate.resolve([staleEp, siblingEp]);
    await pBatch;

    assert.equal(cache.get(`catalog:episode:${staleEp.id}`), undefined);
    assert.equal(cache.get<Episode>(`catalog:episode:${siblingEp.id}`)?.id, siblingEp.id);

    // forceRefresh superseding older in-flight promise
    const oldGate = createDeferred<Episode | null>();
    const newGate = createDeferred<Episode | null>();
    const pOld = loadEpisodeByIdWithCache(staleEp.id, async () => oldGate.promise, { cache });
    const pNew = loadEpisodeByIdWithCache(staleEp.id, async () => newGate.promise, {
      cache,
      forceRefresh: true,
    });

    newGate.resolve(freshEp);
    await pNew;
    oldGate.resolve(staleEp);
    await pOld;

    assert.equal(cache.get<Episode>(`catalog:episode:${staleEp.id}`)?.title, 'New Title');
    assert.equal(cache.get<Episode>(`catalog:episode:story-inv:num:1`)?.title, 'New Title');
  });

  it('purges cached episode-by-ID entries on invalidateCatalogCaches(storyId) and isolates private caches', () => {
    const epA = makeEpisode({ id: 'ep-pub-a', storyId: 'story-purge-a', episodeNumber: 1 });
    const epB = makeEpisode({ id: 'ep-pub-b', storyId: 'story-purge-b', episodeNumber: 1 });

    cacheEpisodeRecord(epA, publicAppCache);
    cacheEpisodeRecord(epB, publicAppCache);

    const userCache = getPrivateCache('user-iso-1');
    userCache.set('private:entitlement:ep-pub-a', { unlocked: true }, 60_000);

    invalidateCatalogCaches('story-purge-a');

    assert.equal(publicAppCache.get('catalog:episode:ep-pub-a'), undefined);
    assert.equal(publicAppCache.get('catalog:episode:story-purge-a:num:1'), undefined);
    assert.equal(publicAppCache.get<Episode>('catalog:episode:ep-pub-b')?.id, 'ep-pub-b');
    // Private user cache must remain completely isolated
    assert.deepEqual(userCache.get('private:entitlement:ep-pub-a'), { unlocked: true });

    invalidateCatalogCaches('story-purge-b');
    clearPrivateCacheForUser('user-iso-1');
  });
});

describe('Phase 2.3 — Admin count query failure safety', () => {
  it('throws when any count query errors or returns null instead of silently coercing to 0', () => {
    assert.throws(
      () =>
        parseAdminCountQueryResults({
          users: { count: 10 },
          bannedUsers: { count: 0 },
          pendingRequests: { count: 1 },
          stories: { count: 5 },
          deletedStories: { count: 0 },
          episodes: { count: null, error: { message: 'timeout' } },
          creators: { count: 2 },
          auditLogs: { count: 20 },
        }),
      /episodes/
    );

    assert.throws(
      () =>
        parseAdminCountQueryResults({
          users: { count: 10 },
          bannedUsers: { count: 0 },
          pendingRequests: { count: 1 },
          stories: { count: null },
          deletedStories: { count: 0 },
          episodes: { count: 3 },
          creators: { count: 2 },
          auditLogs: { count: 20 },
        }),
      /stories/
    );
  });

  it('preserves previous valid counts as stale or reports unavailable (never fake 0) on error', () => {
    const validCounts: AdminDashboardCounts = {
      users: 120,
      bannedUsers: 1,
      pendingRequests: 3,
      stories: 45,
      deletedStories: 2,
      episodes: 3,
      creators: 9,
      auditLogs: 400,
    };

    const stale = resolveAdminSummaryCounts(validCounts, null, { countsError: true });
    assert.equal(stale.status, 'stale');
    assert.equal(stale.isAvailable, true);
    assert.equal(stale.isServerAuthoritative, true);
    assert.equal(stale.episodes, 3);
    assert.equal(stale.users, 120);

    const unavailable = resolveAdminSummaryCounts(null, null, { countsError: true });
    assert.equal(unavailable.status, 'unavailable');
    assert.equal(unavailable.isAvailable, false);
    assert.equal(unavailable.isServerAuthoritative, false);
  });
});
