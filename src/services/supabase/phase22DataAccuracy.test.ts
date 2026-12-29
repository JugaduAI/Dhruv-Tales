import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  AppCache,
  invalidateCatalogCaches,
  publicAppCache,
} from '../cache/appCache';
import {
  resolveAdjacentEpisodeTarget,
  resolveAuthoritativeEpisodeCount,
} from '../player/episodeWindow';
import {
  resolveAdminSummaryCounts,
  type AdminDashboardBundle,
  type AdminDashboardCounts,
} from './adminService';
import {
  cacheEpisodeRecord,
  fetchEpisodesByIdsWithCache,
  loadEpisodeByIdWithCache,
} from './catalogService';
import { DEFAULT_ECONOMY_SETTINGS } from '../access/episodeAccess';
import { DEFAULT_COIN_PACKAGES } from '../payments/PaymentProvider';
import { DEFAULT_CATEGORIES } from './defaultCategories';
import type { Episode, Story } from '../../types';

const ISO_TS = '2026-12-29T02:30:00.000Z';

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
    durationSec: overrides.durationSec ?? 300,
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

function makeBundle(partial?: Partial<AdminDashboardBundle>): AdminDashboardBundle {
  return {
    users: partial?.users ?? [],
    creatorRequests: partial?.creatorRequests ?? [],
    stories: partial?.stories ?? [],
    episodes: partial?.episodes ?? [],
    creators: partial?.creators ?? [],
    categories: partial?.categories ?? DEFAULT_CATEGORIES,
    wallets: partial?.wallets ?? [],
    coinPackages: partial?.coinPackages ?? DEFAULT_COIN_PACKAGES,
    economySettings: partial?.economySettings ?? DEFAULT_ECONOMY_SETTINGS,
    auditLogs: partial?.auditLogs ?? [],
  };
}

describe('Phase 2.2 — Admin Dashboard server-side statistics', () => {
  it('uses exact server counts across every tab even when bundle.episodes is empty on Analytics tab', () => {
    const serverCounts: AdminDashboardCounts = {
      users: 420,
      bannedUsers: 2,
      pendingRequests: 7,
      stories: 310,
      deletedStories: 4,
      episodes: 3,
      creators: 25,
      auditLogs: 1200,
    };

    // Simulate default 'analytics' tab where fetchAdminDashboardBundle omits episodes (episodes: [])
    const analyticsBundle = makeBundle({
      episodes: [],
      stories: [
        {
          id: 's1',
          slug: 's1',
          title: 'Story 1',
          titleHi: 'कहानी 1',
          synopsis: '',
          synopsisHi: '',
          genreId: 'mythology',
          language: 'bilingual',
          creatorId: 'c1',
          creatorOwnerUid: 'u1',
          creatorName: 'Creator',
          coverTheme: 'mythology-gold',
          rating: 4.5,
          totalPlays: 100,
          episodeCount: 3,
          isTrending: false,
          isEditorsPick: false,
          isPopular: false,
          isFeatured: false,
          visibility: 'published',
          format: 'audio',
          isInteractive: false,
          publishedAt: ISO_TS,
          createdAt: ISO_TS,
          updatedAt: ISO_TS,
        } as Story,
      ],
    });

    const resolved = resolveAdminSummaryCounts(serverCounts, analyticsBundle);
    assert.equal(resolved.episodes, 3);
    assert.equal(resolved.users, 420);
    assert.equal(resolved.stories, 310);
    assert.equal(resolved.deletedStories, 4);
    assert.equal(resolved.pendingRequests, 7);
    assert.equal(resolved.creators, 25);
    assert.equal(resolved.auditLogs, 1200);
    assert.equal(resolved.isServerAuthoritative, true);
  });

  it('gracefully falls back to loaded bundle counts only when serverCounts is unavailable', () => {
    const bundle = makeBundle({
      episodes: [
        makeEpisode({ id: 'e1', storyId: 's1', episodeNumber: 1, isDeleted: false }),
        makeEpisode({ id: 'e2', storyId: 's1', episodeNumber: 2, isDeleted: true }),
      ],
    });

    const fallback = resolveAdminSummaryCounts(null, bundle);
    assert.equal(fallback.episodes, 1);
    assert.equal(fallback.isServerAuthoritative, false);
  });
});

describe('Phase 2.2 — Story episode count consistency', () => {
  it('prefers exact server count over stale story.episodeCount (MY LEGACY: 2 stale vs 1 actual)', () => {
    assert.equal(
      resolveAuthoritativeEpisodeCount({
        storyEpisodeCount: 2,
        serverTotalCount: 1,
        serverCountLoaded: true,
        loadedPageLength: 1,
      }),
      1
    );

    // Even when server reports 0 active episodes, 0 must win over stale story.episodeCount
    assert.equal(
      resolveAuthoritativeEpisodeCount({
        storyEpisodeCount: 2,
        serverTotalCount: 0,
        serverCountLoaded: true,
        loadedPageLength: 0,
      }),
      0
    );
  });

  it('falls back to story.episodeCount before server count loads or after an error', () => {
    assert.equal(
      resolveAuthoritativeEpisodeCount({
        storyEpisodeCount: 2,
        serverTotalCount: 0,
        serverCountLoaded: false,
        loadedPageLength: 0,
      }),
      2
    );
  });

  it('ships an idempotent SQL trigger covering insert, delete, soft-delete, restore, and reassignment plus rollback', () => {
    const migrationPath = path.resolve(
      process.cwd(),
      'supabase/migrations/20261229023000_phase2_2_sync_story_episode_counts.sql'
    );
    const rollbackPath = path.resolve(
      process.cwd(),
      'supabase/rollback/20261229023000_phase2_2_sync_story_episode_counts_rollback.sql'
    );

    const migrationSql = fs.readFileSync(migrationPath, 'utf8');
    const rollbackSql = fs.readFileSync(rollbackPath, 'utf8');

    // Trigger handles INSERT, DELETE, and UPDATE OF is_deleted, story_id
    assert.match(migrationSql, /after insert or update of is_deleted, story_id or delete/i);
    assert.match(migrationSql, /old\.story_id is distinct from new\.story_id/i);
    assert.match(migrationSql, /old\.is_deleted is distinct from new\.is_deleted/i);
    assert.match(migrationSql, /is_deleted = false/i);
    // One set-based reconciliation UPDATE (no cursor/loop)
    assert.match(migrationSql, /update public\.stories s/i);
    assert.match(migrationSql, /left join public\.episodes e/i);
    assert.doesNotMatch(migrationSql, /\bfor\s+\w+\s+in\s+select\b/i);
    // Rollback drops only trigger and functions without deleting rows
    assert.match(rollbackSql, /drop trigger if exists trg_sync_story_episode_count/i);
    assert.match(rollbackSql, /drop function if exists public\.trg_sync_story_episode_count/i);
    assert.match(rollbackSql, /drop function if exists public\.sync_story_episode_count/i);
    assert.doesNotMatch(rollbackSql, /delete from|drop table|truncate/i);
  });
});

describe('Phase 2.2 — Duplicate concurrent episode-by-ID request deduplication', () => {
  it('collapses concurrent single-episode and batch requests for the same episode ID into ONE loader call', async () => {
    const cache = new AppCache(50);
    const targetEp = makeEpisode({
      id: 'ep-mahabharat-1',
      storyId: 'story-mahabharat',
      episodeNumber: 1,
    });

    let singleLoaderCalls = 0;
    let batchLoaderCalls = 0;
    const requestedBatchChunks: string[][] = [];

    let resolveSingle!: (ep: Episode | null) => void;
    const singlePromiseGate = new Promise<Episode | null>((resolve) => {
      resolveSingle = resolve;
    });

    const p1 = loadEpisodeByIdWithCache(
      targetEp.id,
      async () => {
        singleLoaderCalls += 1;
        return singlePromiseGate;
      },
      { cache }
    );
    const p2 = loadEpisodeByIdWithCache(
      targetEp.id,
      async () => {
        singleLoaderCalls += 1;
        return targetEp;
      },
      { cache }
    );
    // Concurrent batch call referencing the in-flight ID + a second ID
    const ep2 = makeEpisode({
      id: 'ep-mahabharat-2',
      storyId: 'story-mahabharat',
      episodeNumber: 2,
    });
    const pBatch = fetchEpisodesByIdsWithCache(
      [targetEp.id, ep2.id],
      async (chunk) => {
        batchLoaderCalls += 1;
        requestedBatchChunks.push(chunk);
        return [ep2];
      },
      { cache }
    );

    assert.ok(cache.getInFlight(`catalog:episode:${targetEp.id}`));
    resolveSingle(targetEp);

    const [r1, r2, batchRes] = await Promise.all([p1, p2, pBatch]);
    assert.equal(singleLoaderCalls, 1);
    assert.equal(batchLoaderCalls, 1);
    assert.deepEqual(requestedBatchChunks, [[ep2.id]]);
    assert.equal(r1?.id, targetEp.id);
    assert.equal(r2?.id, targetEp.id);
    assert.equal(batchRes.length, 2);

    // Cross-populated (storyId, episodeNumber) cache keys must be warm
    assert.equal(
      cache.get<Episode>(`catalog:episode:${targetEp.storyId}:num:1`)?.id,
      targetEp.id
    );
    assert.equal(
      cache.get<Episode>(`catalog:episode:${ep2.storyId}:num:2`)?.id,
      ep2.id
    );
  });

  it('invalidates directional nearest-episode caches when a story is invalidated', () => {
    const ep = makeEpisode({ id: 'ep-x', storyId: 'story-gap', episodeNumber: 3 });
    cacheEpisodeRecord(ep, publicAppCache);
    publicAppCache.set('catalog:episode:story-gap:next:1', ep, 60_000);
    publicAppCache.set('catalog:episode:story-gap:previous:5', ep, 60_000);

    invalidateCatalogCaches('story-gap');

    assert.equal(publicAppCache.get('catalog:episode:story-gap:next:1'), undefined);
    assert.equal(publicAppCache.get('catalog:episode:story-gap:previous:5'), undefined);
    assert.equal(publicAppCache.get('catalog:episode:story-gap:num:3'), undefined);
  });
});

describe('Phase 2.2 — Episode numbering gaps after deletion', () => {
  it('skips missing deleted episode numbers in memory when all active episodes are loaded ([1, 3, 5])', () => {
    const ep1 = makeEpisode({ id: 'e1', storyId: 's-gap', episodeNumber: 1 });
    const ep3 = makeEpisode({ id: 'e3', storyId: 's-gap', episodeNumber: 3 });
    const ep5 = makeEpisode({ id: 'e5', storyId: 's-gap', episodeNumber: 5 });
    const loaded = [ep1, ep3, ep5];

    const nextFrom1 = resolveAdjacentEpisodeTarget({
      currentEpisode: ep1,
      loadedStoryEpisodes: loaded,
      totalEpisodesCount: 3,
      direction: 'next',
    });
    assert.equal(nextFrom1.episode?.id, 'e3');
    assert.equal(nextFrom1.hasTarget, true);

    const prevFrom3 = resolveAdjacentEpisodeTarget({
      currentEpisode: ep3,
      loadedStoryEpisodes: loaded,
      totalEpisodesCount: 3,
      direction: 'previous',
    });
    assert.equal(prevFrom3.episode?.id, 'e1');
    assert.equal(prevFrom3.hasTarget, true);

    const nextFrom3 = resolveAdjacentEpisodeTarget({
      currentEpisode: ep3,
      loadedStoryEpisodes: loaded,
      totalEpisodesCount: 3,
      direction: 'next',
    });
    assert.equal(nextFrom3.episode?.id, 'e5');
    assert.equal(nextFrom3.hasTarget, true);

    const nextFrom5 = resolveAdjacentEpisodeTarget({
      currentEpisode: ep5,
      loadedStoryEpisodes: loaded,
      totalEpisodesCount: 3,
      direction: 'next',
    });
    assert.equal(nextFrom5.hasTarget, false);
  });

  it('requests server lookup when only middle Episode 3 of [1, 3, 5] is in memory so Ep 5 is still reachable', () => {
    const ep3 = makeEpisode({ id: 'e3', storyId: 's-gap', episodeNumber: 3 });

    const next = resolveAdjacentEpisodeTarget({
      currentEpisode: ep3,
      loadedStoryEpisodes: [ep3],
      totalEpisodesCount: 3,
      direction: 'next',
    });
    assert.equal(next.hasTarget, true);
    assert.equal(next.episode, null);
    assert.equal(next.fetchNumber, 4);

    const prev = resolveAdjacentEpisodeTarget({
      currentEpisode: ep3,
      loadedStoryEpisodes: [ep3],
      totalEpisodesCount: 3,
      direction: 'previous',
    });
    assert.equal(prev.hasTarget, true);
    assert.equal(prev.episode, null);
    assert.equal(prev.fetchNumber, 2);
  });

  it('stops cleanly at ending episodes and deleted-first-episode boundaries ([3, 5] with count 2)', () => {
    const ep3 = makeEpisode({ id: 'e3', storyId: 's-gap', episodeNumber: 3 });
    const ep5Ending = makeEpisode({
      id: 'e5',
      storyId: 's-gap',
      episodeNumber: 5,
      isEnding: true,
    });

    const prevFromFirst = resolveAdjacentEpisodeTarget({
      currentEpisode: ep3,
      loadedStoryEpisodes: [ep3, ep5Ending],
      totalEpisodesCount: 2,
      direction: 'previous',
    });
    assert.equal(prevFromFirst.hasTarget, false);

    const nextFromEnding = resolveAdjacentEpisodeTarget({
      currentEpisode: ep5Ending,
      loadedStoryEpisodes: [ep3, ep5Ending],
      totalEpisodesCount: 2,
      direction: 'next',
    });
    assert.equal(nextFromEnding.hasTarget, false);
  });
});
