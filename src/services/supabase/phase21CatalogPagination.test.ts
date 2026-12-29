import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  invalidateCatalogCaches,
  publicAppCache,
} from '../cache/appCache';
import {
  collectMissingReferenceIds,
  computeEpisodePageForNumber,
  DEFAULT_EPISODES_PAGE_SIZE,
  HOMEPAGE_SECTION_LIMIT,
  mergeUniqueEpisodes,
  mergeUniqueStories,
  resolveAdjacentEpisodeTarget,
  resolveGenreCountMap,
} from '../player/episodeWindow';
import {
  buildHomepageStorySectionsQueryPlan,
  computePaginationRange,
} from './catalogService';
import type { Category, Episode, SiteSettings, Story } from '../../types';

const ISO_TS = '2026-12-29T00:00:00.000Z';

function makeStory(overrides: Partial<Story> & { id: string }): Story {
  return {
    id: overrides.id,
    slug: overrides.id,
    title: overrides.title ?? `Story ${overrides.id}`,
    titleHi: overrides.titleHi ?? `कहानी ${overrides.id}`,
    synopsis: overrides.synopsis ?? 'Synopsis',
    synopsisHi: overrides.synopsisHi ?? 'सारांश',
    genreId: overrides.genreId ?? 'mythology',
    language: overrides.language ?? 'bilingual',
    creatorId: overrides.creatorId ?? 'creator-1',
    creatorOwnerUid: overrides.creatorOwnerUid ?? 'uid-1',
    creatorName: overrides.creatorName ?? 'Creator One',
    coverTheme: overrides.coverTheme ?? 'mythology-gold',
    rating: overrides.rating ?? 4.5,
    totalPlays: overrides.totalPlays ?? 100,
    episodeCount: overrides.episodeCount ?? 100,
    isTrending: overrides.isTrending ?? false,
    isEditorsPick: overrides.isEditorsPick ?? false,
    isPopular: overrides.isPopular ?? false,
    isFeatured: overrides.isFeatured ?? false,
    visibility: overrides.visibility ?? 'published',
    format: overrides.format ?? 'audio',
    isInteractive: overrides.isInteractive ?? false,
    publishedAt: overrides.publishedAt ?? ISO_TS,
    createdAt: overrides.createdAt ?? ISO_TS,
    updatedAt: overrides.updatedAt ?? ISO_TS,
  };
}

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

describe('Phase 2.1 — Homepage bounded query planning', () => {
  it('clamps sectionLimit strictly within 10..15 and deduplicates pinned hero/manual_stories IDs', () => {
    const siteSettings: Pick<SiteSettings, 'heroBanners' | 'homepageSections'> = {
      heroBanners: [
        {
          id: 'b1',
          active: true,
          sortOrder: 1,
          storyId: 'story-hero-1',
          titleEn: 'H1',
          titleHi: 'H1',
          subtitleEn: '',
          subtitleHi: '',
          ctaLabelEn: 'Listen',
          ctaLabelHi: 'सुनें',
        },
        {
          id: 'b2',
          active: false,
          sortOrder: 2,
          storyId: 'story-inactive-hero',
          titleEn: 'H2',
          titleHi: 'H2',
          subtitleEn: '',
          subtitleHi: '',
          ctaLabelEn: 'Listen',
          ctaLabelHi: 'सुनें',
        },
        {
          id: 'b3',
          active: true,
          sortOrder: 3,
          storyId: 'story-hero-1',
          titleEn: 'H3',
          titleHi: 'H3',
          subtitleEn: '',
          subtitleHi: '',
          ctaLabelEn: 'Listen',
          ctaLabelHi: 'सुनें',
        },
      ],
      homepageSections: [
        {
          id: 's1',
          visible: true,
          sortOrder: 1,
          source: 'manual_stories',
          titleEn: 'Curated',
          titleHi: 'चुनिंदा',
          storyIds: ['story-manual-1', 'story-hero-1', 'story-manual-2'],
        },
        {
          id: 's2',
          visible: false,
          sortOrder: 2,
          source: 'manual_stories',
          titleEn: 'Hidden',
          titleHi: 'छिपा',
          storyIds: ['story-hidden-manual'],
        },
      ],
    };

    const tooLarge = buildHomepageStorySectionsQueryPlan(siteSettings, 200);
    assert.equal(tooLarge.sectionLimit, 15);
    assert.equal(HOMEPAGE_SECTION_LIMIT, 15);
    assert.deepEqual(tooLarge.pinnedStoryIds, [
      'story-hero-1',
      'story-manual-1',
      'story-manual-2',
    ]);

    const tooSmall = buildHomepageStorySectionsQueryPlan(siteSettings, 2);
    assert.equal(tooSmall.sectionLimit, 10);
  });

  it('produces zero duplicate IDs and caps pinned story IDs for extreme configs', () => {
    const manyIds = Array.from({ length: 100 }, (_, i) => `story-${i}`);
    const siteSettings: Pick<SiteSettings, 'heroBanners' | 'homepageSections'> = {
      heroBanners: [],
      homepageSections: [
        {
          id: 's1',
          visible: true,
          sortOrder: 1,
          source: 'manual_stories',
          titleEn: 'Curated',
          titleHi: 'चुनिंदा',
          storyIds: manyIds,
        },
      ],
    };

    const plan = buildHomepageStorySectionsQueryPlan(siteSettings, 12);
    assert.equal(plan.sectionLimit, 12);
    assert.ok(plan.pinnedStoryIds.length <= 30);
    assert.equal(new Set(plan.pinnedStoryIds).size, plan.pinnedStoryIds.length);
  });
});

describe('Phase 2.1 — 25-episode pagination & direct resume windows', () => {
  it('maps episode numbers to the exact 25-episode page (including Ep 85 and >5,000)', () => {
    assert.equal(DEFAULT_EPISODES_PAGE_SIZE, 25);
    assert.equal(computeEpisodePageForNumber(1), 1);
    assert.equal(computeEpisodePageForNumber(25), 1);
    assert.equal(computeEpisodePageForNumber(26), 2);
    assert.equal(computeEpisodePageForNumber(85), 4);
    assert.equal(computeEpisodePageForNumber(5025), 201);
    assert.equal(computeEpisodePageForNumber(5026), 202);
  });

  it('resolves pagination ranges accurately beyond 5,000 episodes', () => {
    const range202 = computePaginationRange(202, 25);
    assert.deepEqual(range202, {
      page: 202,
      pageSize: 25,
      from: 5025,
      to: 5049,
    });
  });

  it('supports direct Episode 85 resume with ONLY Episode 85 in memory', () => {
    const ep85 = makeEpisode({ id: 'ep-85', storyId: 'story-epic', episodeNumber: 85 });

    const prev = resolveAdjacentEpisodeTarget({
      currentEpisode: ep85,
      loadedStoryEpisodes: [ep85],
      totalEpisodesCount: 120,
      direction: 'previous',
    });
    assert.deepEqual(prev, {
      episode: null,
      fetchNumber: 84,
      hasTarget: true,
    });

    const next = resolveAdjacentEpisodeTarget({
      currentEpisode: ep85,
      loadedStoryEpisodes: [ep85],
      totalEpisodesCount: 120,
      direction: 'next',
    });
    assert.deepEqual(next, {
      episode: null,
      fetchNumber: 86,
      hasTarget: true,
    });
  });

  it('autoplays seamlessly across 25-episode page boundaries (Ep 25 -> Ep 26)', () => {
    const page1 = Array.from({ length: 25 }, (_, idx) =>
      makeEpisode({
        id: `ep-${idx + 1}`,
        storyId: 'story-serial',
        episodeNumber: idx + 1,
      })
    );
    const ep25 = page1[24];
    const ep24 = page1[23];

    const inPagePrev = resolveAdjacentEpisodeTarget({
      currentEpisode: ep25,
      loadedStoryEpisodes: page1,
      totalEpisodesCount: 60,
      direction: 'previous',
    });
    assert.equal(inPagePrev.episode?.id, ep24.id);
    assert.equal(inPagePrev.fetchNumber, null);
    assert.equal(inPagePrev.hasTarget, true);

    const crossPageNext = resolveAdjacentEpisodeTarget({
      currentEpisode: ep25,
      loadedStoryEpisodes: page1,
      totalEpisodesCount: 60,
      direction: 'next',
    });
    assert.equal(crossPageNext.episode, null);
    assert.equal(crossPageNext.fetchNumber, 26);
    assert.equal(crossPageNext.hasTarget, true);
  });

  it('stops playback at Episode 1 previous and at ending episodes', () => {
    const ep1 = makeEpisode({ id: 'ep-1', storyId: 's1', episodeNumber: 1 });
    assert.deepEqual(
      resolveAdjacentEpisodeTarget({
        currentEpisode: ep1,
        loadedStoryEpisodes: [ep1],
        totalEpisodesCount: 10,
        direction: 'previous',
      }),
      { episode: null, fetchNumber: null, hasTarget: false }
    );

    const ending = makeEpisode({
      id: 'ep-10',
      storyId: 's1',
      episodeNumber: 10,
      isEnding: true,
    });
    assert.deepEqual(
      resolveAdjacentEpisodeTarget({
        currentEpisode: ending,
        loadedStoryEpisodes: [ending],
        totalEpisodesCount: 50,
        direction: 'next',
      }),
      { episode: null, fetchNumber: null, hasTarget: false }
    );
  });

  it('handles catalogs exceeding 5,000 episodes without truncating next/previous targets', () => {
    const ep5025 = makeEpisode({
      id: 'ep-5025',
      storyId: 'story-mega',
      episodeNumber: 5025,
    });

    const next = resolveAdjacentEpisodeTarget({
      currentEpisode: ep5025,
      loadedStoryEpisodes: [ep5025],
      totalEpisodesCount: 5100,
      direction: 'next',
    });
    assert.deepEqual(next, {
      episode: null,
      fetchNumber: 5026,
      hasTarget: true,
    });

    const prev = resolveAdjacentEpisodeTarget({
      currentEpisode: ep5025,
      loadedStoryEpisodes: [ep5025],
      totalEpisodesCount: 5100,
      direction: 'previous',
    });
    assert.deepEqual(prev, {
      episode: null,
      fetchNumber: 5024,
      hasTarget: true,
    });
  });
});

describe('Phase 2.1 — Merge helpers, missing refs & genre counts', () => {
  it('deduplicates merged stories and sorts merged episodes deterministically', () => {
    const s1Old = makeStory({ id: 's1', title: 'Old' });
    const s1New = makeStory({ id: 's1', title: 'New' });
    const s2 = makeStory({ id: 's2', title: 'Second' });
    const mergedStories = mergeUniqueStories([s1Old], [s1New, s2]);
    assert.equal(mergedStories.length, 2);
    assert.equal(mergedStories.find((s) => s.id === 's1')?.title, 'New');

    const ep85 = makeEpisode({ id: 'ep-85', storyId: 's1', episodeNumber: 85 });
    const ep1 = makeEpisode({ id: 'ep-1', storyId: 's1', episodeNumber: 1 });
    const ep1Other = makeEpisode({ id: 'ep-1-b', storyId: 's2', episodeNumber: 1 });
    const mergedEps = mergeUniqueEpisodes([ep85, ep1Other], [ep1, ep85]);
    assert.deepEqual(
      mergedEps.map((e) => `${e.storyId}:${e.episodeNumber}`),
      ['s1:1', 's1:85', 's2:1']
    );
  });

  it('collects only missing, deduplicated, bounded reference IDs', () => {
    const missing = collectMissingReferenceIds(
      ['a', 'b', 'a', 'c', '', null, 'd', 'e'],
      new Set(['b']),
      3
    );
    assert.deepEqual(missing, ['a', 'c', 'd']);
  });

  it('prefers exact server genre counts over bounded loaded story slices', () => {
    const categories: Category[] = [
      {
        id: 'mythology',
        slug: 'mythology',
        nameEn: 'Mythology',
        nameHi: 'पौराणिक',
        sortOrder: 1,
        isActive: true,
      },
      {
        id: 'thriller',
        slug: 'thriller',
        nameEn: 'Thriller',
        nameHi: 'थ्रिलर',
        sortOrder: 2,
        isActive: true,
      },
    ];
    const loaded = [makeStory({ id: 's1', genreId: 'mythology' })];
    const resolved = resolveGenreCountMap(categories, loaded, { mythology: 5402 });
    assert.equal(resolved.mythology, 5402);
    assert.equal(resolved.thriller, 0);
  });
});

describe('Phase 2.1 — Cache invalidation', () => {
  it('clears homepage, genre counts, search, and scoped story/episode caches while preserving unrelated stories', () => {
    publicAppCache.clear();
    publicAppCache.set('catalog:homepage:15:none', { ok: true }, 60_000);
    publicAppCache.set('catalog:genre_counts:mythology', { mythology: 10 }, 60_000);
    publicAppCache.set('catalog:search:test', { stories: [] }, 60_000);
    publicAppCache.set('catalog:story:s-target', { id: 's-target' }, 60_000);
    publicAppCache.set('catalog:episodes:s-target:1:25', { episodes: [] }, 60_000);
    publicAppCache.set('catalog:episode:s-target:num:85', { id: 'ep-85' }, 60_000);
    publicAppCache.set('catalog:story:s-other', { id: 's-other' }, 60_000);
    publicAppCache.set('catalog:episodes:s-other:1:25', { episodes: [] }, 60_000);
    publicAppCache.set('catalog:episode:s-other:num:1', { id: 'ep-other-1' }, 60_000);

    invalidateCatalogCaches('s-target');

    assert.equal(publicAppCache.get('catalog:homepage:15:none'), undefined);
    assert.equal(publicAppCache.get('catalog:genre_counts:mythology'), undefined);
    assert.equal(publicAppCache.get('catalog:search:test'), undefined);
    assert.equal(publicAppCache.get('catalog:story:s-target'), undefined);
    assert.equal(publicAppCache.get('catalog:episodes:s-target:1:25'), undefined);
    assert.equal(publicAppCache.get('catalog:episode:s-target:num:85'), undefined);

    // Unrelated story caches remain intact on scoped invalidation
    assert.deepEqual(publicAppCache.get('catalog:story:s-other'), { id: 's-other' });
    assert.deepEqual(publicAppCache.get('catalog:episodes:s-other:1:25'), { episodes: [] });
    assert.deepEqual(publicAppCache.get('catalog:episode:s-other:num:1'), { id: 'ep-other-1' });

    // Full invalidation clears remaining story/episode caches
    invalidateCatalogCaches();
    assert.equal(publicAppCache.get('catalog:story:s-other'), undefined);
    assert.equal(publicAppCache.get('catalog:episodes:s-other:1:25'), undefined);
    assert.equal(publicAppCache.get('catalog:episode:s-other:num:1'), undefined);
  });
});
