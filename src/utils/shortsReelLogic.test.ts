import test from 'node:test';
import assert from 'node:assert/strict';
import type { Episode } from '../types';
import {
  buildShortsSlideDescriptors,
  formatCreatorHandle,
  getCreatorInitials,
  resolveActiveSlideIndex,
  resolveSteppedSlideIndex,
  resolveVerticalStepDirection,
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
