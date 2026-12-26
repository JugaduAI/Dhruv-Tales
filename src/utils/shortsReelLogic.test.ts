import test from 'node:test';
import assert from 'node:assert/strict';
import type { Episode } from '../types';
import {
  buildShortsSlideDescriptors,
  computeVerticalCylinderRollTransform,
  extractEpisodeIdFromBookmarkTarget,
  formatCreatorHandle,
  getCreatorInitials,
  getEpisodeBookmarkTargetId,
  IDLE_FADE_DELAY_MS,
  isEpisodeBookmarkTarget,
  resolveActiveSlideIndex,
  resolveSteppedSlideIndex,
  resolveStoryTrailerMediaRef,
  resolveVerticalStepDirection,
  shouldHidePlayerControls,
  shouldShowIdleParticles,
} from './shortsReelLogic';

function makeEpisode(id: string, episodeNumber: number, priceCoins = 0): Episode {
  return {
    id,
    storyId: 'story-1',
    creatorOwnerUid: 'creator-1',
    episodeNumber,
    title: `Episode ${episodeNumber}`,
    titleHi: `एपिसोड ${episodeNumber}`,
    description: '',
    descriptionHi: '',
    durationSec: 120,
    priceCoins,
    mediaRef: { provider: 'demo', id: `demo-${id}`, type: 'audio' },
    publishedAt: '2026-01-01T00:00:00Z',
  };
}

test('resolveActiveSlideIndex snaps cleanly to nearest episode slide and clamps bounds', () => {
  assert.equal(resolveActiveSlideIndex(0, 800, 5), 0);
  assert.equal(resolveActiveSlideIndex(380, 800, 5), 0);
  assert.equal(resolveActiveSlideIndex(420, 800, 5), 1);
  assert.equal(resolveActiveSlideIndex(800, 800, 5), 1);
  assert.equal(resolveActiveSlideIndex(1650, 800, 5), 2);
  assert.equal(resolveActiveSlideIndex(99999, 800, 5), 4);
  assert.equal(resolveActiveSlideIndex(-120, 800, 5), 0);
  assert.equal(resolveActiveSlideIndex(500, 0, 5), 0);
  assert.equal(resolveActiveSlideIndex(500, 800, 0), 0);
});

test('resolveVerticalStepDirection filters micro-scroll jitter and identifies direction', () => {
  assert.equal(resolveVerticalStepDirection(10), 0);
  assert.equal(resolveVerticalStepDirection(-20), 0);
  assert.equal(resolveVerticalStepDirection(40), 1);
  assert.equal(resolveVerticalStepDirection(-55), -1);
  assert.equal(resolveVerticalStepDirection(Number.NaN), 0);
});

test('resolveSteppedSlideIndex steps up/down without exceeding episode boundaries', () => {
  assert.equal(resolveSteppedSlideIndex(0, 1, 3), 1);
  assert.equal(resolveSteppedSlideIndex(0, -1, 3), 0);
  assert.equal(resolveSteppedSlideIndex(2, 1, 3), 2);
  assert.equal(resolveSteppedSlideIndex(2, -1, 3), 1);
  assert.equal(resolveSteppedSlideIndex(1, 0, 3), 1);
});

test('formatCreatorHandle preserves existing @handle or derives a clean slug', () => {
  assert.equal(
    formatCreatorHandle({ handle: '@Cartoon_maker143k', name: 'Cartoon Maker' }, 'Fallback'),
    '@Cartoon_maker143k'
  );
  assert.equal(
    formatCreatorHandle({ handle: 'dhruv_studio', name: 'Dhruv Studio' }, 'Fallback'),
    '@dhruv_studio'
  );
  assert.equal(formatCreatorHandle(undefined, 'Aarav Sharma'), '@aarav_sharma');
  assert.equal(formatCreatorHandle(undefined, '   '), '@dhruvtales');
});

test('getCreatorInitials generates clean 2-character badges', () => {
  assert.equal(getCreatorInitials('Aarav Sharma'), 'AS');
  assert.equal(getCreatorInitials('Dhruv'), 'DH');
  assert.equal(getCreatorInitials(''), 'DT');
});

test('buildShortsSlideDescriptors classifies active, preview, and locked episodes accurately', () => {
  const eps = [makeEpisode('ep-1', 1, 0), makeEpisode('ep-2', 2, 0), makeEpisode('ep-3', 3, 25)];
  const descriptors = buildShortsSlideDescriptors(eps, 0, 'ep-1', (ep) => ep.priceCoins === 0);

  assert.equal(descriptors[0].status, 'active');
  assert.equal(descriptors[0].isCurrentEpisode, true);
  assert.equal(descriptors[1].status, 'preview');
  assert.equal(descriptors[1].isUnlocked, true);
  assert.equal(descriptors[2].status, 'locked');
  assert.equal(descriptors[2].isUnlocked, false);
});

test('per-episode bookmark target IDs isolate Episode 1 from Episode 2 and story-level bookmarks', () => {
  const ep1Target = getEpisodeBookmarkTargetId('ep-1');
  const ep2Target = getEpisodeBookmarkTargetId('ep-2');

  assert.equal(ep1Target, 'ep:ep-1');
  assert.equal(ep2Target, 'ep:ep-2');
  assert.notEqual(ep1Target, ep2Target);
  assert.equal(getEpisodeBookmarkTargetId('ep:ep-1'), 'ep:ep-1');

  assert.equal(isEpisodeBookmarkTarget(ep1Target), true);
  assert.equal(isEpisodeBookmarkTarget('story-1'), false);
  assert.equal(extractEpisodeIdFromBookmarkTarget(ep1Target), 'ep-1');
  assert.equal(extractEpisodeIdFromBookmarkTarget('story-1'), null);
});

test('12s idle auto-fade & ambient particles activate ONLY during uninterrupted unlocked playback', () => {
  assert.ok(IDLE_FADE_DELAY_MS >= 10_000 && IDLE_FADE_DELAY_MS <= 15_000);

  const activeIdle = {
    isExpanded: true,
    isPlaying: true,
    isIdle: true,
    hasOverlayOpen: false,
    isScrubbing: false,
    accessAllowed: true,
  };
  assert.equal(shouldHidePlayerControls(activeIdle), true);
  assert.equal(shouldShowIdleParticles(activeIdle), true);

  // Never hide while paused, interacting, scrubbing, locked, or reading Details/Episodes drawer
  assert.equal(shouldHidePlayerControls({ ...activeIdle, isPlaying: false }), false);
  assert.equal(shouldShowIdleParticles({ ...activeIdle, isPlaying: false }), false);
  assert.equal(shouldHidePlayerControls({ ...activeIdle, isIdle: false }), false);
  assert.equal(shouldHidePlayerControls({ ...activeIdle, hasOverlayOpen: true }), false);
  assert.equal(shouldHidePlayerControls({ ...activeIdle, isScrubbing: true }), false);
  assert.equal(shouldHidePlayerControls({ ...activeIdle, accessAllowed: false }), false);
});

test('computeVerticalCylinderRollTransform stays flat at rest and curves smoothly during scroll', () => {
  const rest = computeVerticalCylinderRollTransform(0);
  assert.equal(rest.rotateXDeg, 0);
  assert.equal(rest.translateZ, 0);
  assert.equal(rest.scale, 1);
  assert.equal(rest.opacity, 1);

  const rollingDown = computeVerticalCylinderRollTransform(0.6);
  assert.ok(rollingDown.rotateXDeg < 0);
  assert.ok(rollingDown.translateZ < 0);
  assert.ok(rollingDown.scale < 1 && rollingDown.scale >= 0.88);

  const rollingUp = computeVerticalCylinderRollTransform(-0.6);
  assert.ok(rollingUp.rotateXDeg > 0);
  assert.equal(rollingUp.translateZ, rollingDown.translateZ);
});

test('resolveStoryTrailerMediaRef prefers dedicated Creator Studio trailer over Episode 1 media', () => {
  const ep1 = makeEpisode('ep-1', 1, 0);
  const trailerVideo = { provider: 's3' as const, id: 'trailers/story-1/trailer-vid.mp4', type: 'video' as const };
  const trailerAudio = { provider: 's3' as const, id: 'trailers/story-1/trailer-aud.mp3', type: 'audio' as const };

  const resVideo = resolveStoryTrailerMediaRef({ id: 'story-1' }, [ep1], {
    storyId: 'story-1',
    videoRef: trailerVideo,
    audioRef: trailerAudio,
    updatedAt: '2026-01-01T00:00:00Z',
  });
  assert.equal(resVideo.source, 'trailer');
  assert.deepEqual(resVideo.mediaRef, trailerVideo);

  const resAudio = resolveStoryTrailerMediaRef({ id: 'story-1' }, [ep1], {
    storyId: 'story-1',
    audioRef: trailerAudio,
    updatedAt: '2026-01-01T00:00:00Z',
  });
  assert.equal(resAudio.source, 'trailer');
  assert.deepEqual(resAudio.mediaRef, trailerAudio);

  const resFallback = resolveStoryTrailerMediaRef({ id: 'story-1' }, [ep1], null);
  assert.equal(resFallback.source, 'episode');
  assert.equal(resFallback.mediaRef?.id, 'demo-ep-1');
});
