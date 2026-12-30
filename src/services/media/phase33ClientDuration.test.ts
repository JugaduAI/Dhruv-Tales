import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  applyEpisodeMediaVersionUpdate,
  resolveInitialPlaybackDurationSec,
} from './durationHelper.js';
import { formatMediaDurationShort, formatStorageBytes } from './mediaManagerClient.js';
import type { Episode } from '../../types/index.js';

function makeEpisode(overrides?: Partial<Episode>): Episode {
  return {
    id: 'ep-1',
    storyId: 'story-1',
    creatorOwnerUid: '11111111-1111-4111-8111-111111111111',
    episodeNumber: 1,
    title: 'Test Episode',
    titleHi: 'परीक्षण अध्याय',
    description: 'Summary',
    descriptionHi: 'सारांश',
    durationSec: 24,
    priceCoins: 0,
    mediaRef: { provider: 's3', id: 'Dhruv-Tales/a/s/ep-1/audio/v2.mp3', type: 'audio' },
    audioRef: { provider: 's3', id: 'Dhruv-Tales/a/s/ep-1/audio/v2.mp3', type: 'audio' },
    videoMediaRef: { provider: 's3', id: 'Dhruv-Tales/a/s/ep-1/video/v1.mp4', type: 'video' },
    publishedAt: '2026-12-01T00:00:00.000Z',
    createdAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('Phase 3.3 — Stale Duration Bug Fix & Independent Media Updates', () => {
  it('prefers new 24s episode duration over stale 18s listening history', () => {
    const ep = makeEpisode({ durationSec: 24, audioDurationSec: 24 });
    const resolved = resolveInitialPlaybackDurationSec({
      episode: ep,
      format: 'audio',
      priorHistory: { durationSec: 18 },
    });
    assert.equal(resolved, 24);
  });

  it('resolves independent audioDurationSec vs videoDurationSec', () => {
    const ep = makeEpisode({
      durationSec: 24,
      audioDurationSec: 24,
      videoDurationSec: 38,
    });
    assert.equal(
      resolveInitialPlaybackDurationSec({ episode: ep, format: 'audio', priorHistory: { durationSec: 18 } }),
      24
    );
    assert.equal(
      resolveInitialPlaybackDurationSec({ episode: ep, format: 'video', priorHistory: { durationSec: 18 } }),
      38
    );
  });

  it('falls back to prior history duration ONLY when episode has no valid duration', () => {
    const ep = makeEpisode({ durationSec: 0, audioDurationSec: undefined });
    assert.equal(
      resolveInitialPlaybackDurationSec({ episode: ep, format: 'audio', priorHistory: { durationSec: 18 } }),
      18
    );
  });

  it('updates audio ref & duration without touching video ref or video duration', () => {
    const ep = makeEpisode({ audioDurationSec: 24, videoDurationSec: 38 });
    const updated = applyEpisodeMediaVersionUpdate(ep, {
      category: 'audio',
      objectPath: 'Dhruv-Tales/a/s/ep-1/audio/v1.mp3',
      durationSec: 18,
    });
    assert.equal(updated.mediaRef.id, 'Dhruv-Tales/a/s/ep-1/audio/v1.mp3');
    assert.equal(updated.audioRef?.id, 'Dhruv-Tales/a/s/ep-1/audio/v1.mp3');
    assert.equal(updated.audioDurationSec, 18);
    assert.equal(updated.durationSec, 18);
    assert.equal(updated.videoMediaRef?.id, 'Dhruv-Tales/a/s/ep-1/video/v1.mp4');
    assert.equal(updated.videoDurationSec, 38);
  });

  it('updates video ref & duration without touching audio ref or audio duration', () => {
    const ep = makeEpisode({ audioDurationSec: 24, videoDurationSec: 38 });
    const updated = applyEpisodeMediaVersionUpdate(ep, {
      category: 'video',
      objectPath: 'Dhruv-Tales/a/s/ep-1/video/v2.mp4',
      durationSec: 52,
    });
    assert.equal(updated.videoMediaRef?.id, 'Dhruv-Tales/a/s/ep-1/video/v2.mp4');
    assert.equal(updated.videoDurationSec, 52);
    assert.equal(updated.mediaRef.id, 'Dhruv-Tales/a/s/ep-1/audio/v2.mp3');
    assert.equal(updated.audioDurationSec, 24);
    assert.equal(updated.durationSec, 24);
  });

  it('formats storage bytes and short durations cleanly', () => {
    assert.equal(formatStorageBytes(512), '512 B');
    assert.equal(formatStorageBytes(null), 'Unknown size');
    assert.equal(formatMediaDurationShort(18), '0:18');
    assert.equal(formatMediaDurationShort(125), '2:05');
    assert.equal(formatMediaDurationShort(3665), '1:01:05');
    assert.equal(formatMediaDurationShort(0), '—');
  });

  it('CreatorMediaManager contains NO quota bars, limits, remaining space, or upgrade prompts', () => {
    const src = fs.readFileSync(
      path.resolve('src/components/studio/CreatorMediaManager.tsx'),
      'utf8'
    );
    assert.equal(/upgrade plan|upgrade storage|storage limit|max storage|remaining space|% of quota|quota used/i.test(src), false);
    assert.ok(src.includes('reclaimableArchivedBytes'));
  });
});
