import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildUploadedDemoReels } from './demoReelsLogic';
import type { Episode, EpisodeDemoReelRecord, Story, StoryTrailerRecord } from '../types';

function makeStory(overrides: Partial<Story> = {}): Story {
  return {
    id: overrides.id ?? 'story-1',
    slug: 'story-1',
    title: 'Story One',
    titleHi: 'कहानी एक',
    synopsis: 'Synopsis',
    synopsisHi: 'सारांश',
    genreId: 'mythology',
    language: 'hi',
    creatorId: 'creator-1',
    creatorOwnerUid: 'uid-1',
    creatorName: 'Creator',
    coverTheme: 'mythology-gold',
    rating: 4.8,
    totalPlays: 100,
    episodeCount: 2,
    isTrending: false,
    isEditorsPick: false,
    isPopular: false,
    isFeatured: false,
    visibility: 'published',
    format: 'hybrid',
    isInteractive: false,
    publishedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeEpisode(overrides: Partial<Episode> = {}): Episode {
  return {
    id: overrides.id ?? 'ep-1',
    storyId: overrides.storyId ?? 'story-1',
    creatorOwnerUid: 'uid-1',
    episodeNumber: overrides.episodeNumber ?? 1,
    title: overrides.title ?? 'Episode 1',
    titleHi: overrides.titleHi ?? 'एपिसोड 1',
    durationSec: 180,
    priceCoins: 0,
    mediaRef: { provider: 'gcs', id: 'https://cdn.example.com/ep1.mp3', type: 'audio' },
    publishedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('buildUploadedDemoReels', () => {
  it('returns empty array when no creator has uploaded a demo or intro reel', () => {
    const res = buildUploadedDemoReels({
      stories: [makeStory()],
      episodes: [makeEpisode()],
      storyTrailers: {},
      episodeReels: {},
    });
    assert.deepEqual(res, []);
  });

  it('includes story trailer from local store and prefers video over audio', () => {
    const story = makeStory({ id: 's1' });
    const trailers: Record<string, StoryTrailerRecord> = {
      s1: {
        storyId: 's1',
        title: 'Official Intro',
        audioRef: { provider: 'gcs', id: 'https://cdn.example.com/a.mp3', type: 'audio' },
        videoRef: { provider: 'gcs', id: 'https://cdn.example.com/v.mp4', type: 'video' },
        updatedAt: '2026-02-01T00:00:00.000Z',
      },
    };
    const res = buildUploadedDemoReels({
      stories: [story],
      episodes: [],
      storyTrailers: trailers,
      episodeReels: {},
    });
    assert.equal(res.length, 1);
    assert.equal(res[0].scope, 'story');
    assert.equal(res[0].mediaKind, 'video');
    assert.equal(res[0].title, 'Official Intro');
    assert.equal(res[0].mediaRef.id, 'https://cdn.example.com/v.mp4');
  });

  it('includes story.trailerMediaRef from database when no local override exists', () => {
    const story = makeStory({
      id: 's-db',
      trailerMediaRef: { provider: 'gcs', id: 'https://cdn.example.com/db-intro.mp3', type: 'audio' },
    });
    const res = buildUploadedDemoReels({
      stories: [story],
      episodes: [],
      storyTrailers: {},
      episodeReels: {},
    });
    assert.equal(res.length, 1);
    assert.equal(res[0].mediaKind, 'audio');
    assert.equal(res[0].mediaRef.id, 'https://cdn.example.com/db-intro.mp3');
  });

  it('orders story intro reel before episode demo reels sorted by episodeNumber when scoped to a story', () => {
    const s1 = makeStory({ id: 's1' });
    const s2 = makeStory({ id: 's2' });
    const ep1 = makeEpisode({ id: 'ep-1', storyId: 's1', episodeNumber: 1 });
    const ep2 = makeEpisode({ id: 'ep-2', storyId: 's1', episodeNumber: 2 });
    const epOther = makeEpisode({ id: 'ep-other', storyId: 's2', episodeNumber: 1 });

    const storyTrailers: Record<string, StoryTrailerRecord> = {
      s1: {
        storyId: 's1',
        audioRef: { provider: 'gcs', id: 'https://cdn.example.com/s1-intro.mp3', type: 'audio' },
        updatedAt: '2026-02-01T00:00:00.000Z',
      },
    };
    const episodeReels: Record<string, EpisodeDemoReelRecord> = {
      's1::ep-2': {
        storyId: 's1',
        episodeId: 'ep-2',
        videoRef: { provider: 'gcs', id: 'https://cdn.example.com/ep2-demo.mp4', type: 'video' },
        updatedAt: '2026-02-05T00:00:00.000Z',
      },
      's1::ep-1': {
        storyId: 's1',
        episodeId: 'ep-1',
        audioRef: { provider: 'gcs', id: 'https://cdn.example.com/ep1-demo.mp3', type: 'audio' },
        updatedAt: '2026-02-04T00:00:00.000Z',
      },
      's2::ep-other': {
        storyId: 's2',
        episodeId: 'ep-other',
        audioRef: { provider: 'gcs', id: 'https://cdn.example.com/other.mp3', type: 'audio' },
        updatedAt: '2026-02-06T00:00:00.000Z',
      },
    };

    const scoped = buildUploadedDemoReels({
      stories: [s1, s2],
      episodes: [ep1, ep2, epOther],
      storyTrailers,
      episodeReels,
      storyId: 's1',
    });

    assert.equal(scoped.length, 3);
    assert.deepEqual(
      scoped.map((i) => (i.scope === 'story' ? 'story' : `ep-${i.episode?.episodeNumber}`)),
      ['story', 'ep-1', 'ep-2']
    );

    const catalogWide = buildUploadedDemoReels({
      stories: [s1, s2],
      episodes: [ep1, ep2, epOther],
      storyTrailers,
      episodeReels,
    });
    assert.equal(catalogWide.length, 4);
    assert.equal(catalogWide[0].story.id, 's2');
  });

  it('ignores orphaned or empty episode demo reels', () => {
    const s1 = makeStory({ id: 's1' });
    const ep1 = makeEpisode({ id: 'ep-1', storyId: 's1' });
    const episodeReels: Record<string, EpisodeDemoReelRecord> = {
      's1::missing-ep': {
        storyId: 's1',
        episodeId: 'missing-ep',
        audioRef: { provider: 'gcs', id: 'https://cdn.example.com/a.mp3', type: 'audio' },
        updatedAt: '2026-02-01T00:00:00.000Z',
      },
      's1::ep-1': {
        storyId: 's1',
        episodeId: 'ep-1',
        audioRef: { provider: 'gcs', id: '   ', type: 'audio' },
        videoRef: null,
        updatedAt: '2026-02-01T00:00:00.000Z',
      },
    };

    const res = buildUploadedDemoReels({
      stories: [s1],
      episodes: [ep1],
      storyTrailers: {},
      episodeReels,
    });
    assert.deepEqual(res, []);
  });
});
