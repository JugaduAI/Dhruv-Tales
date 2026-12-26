import test from 'node:test';
import assert from 'node:assert/strict';
import {
  hasAnyUnavailableEpisodeMedia,
  isEpisodeMediaUnavailable,
  isLegacyDriveUrl,
  isMediaRefUnavailable,
  isUnavailableMediaProvider,
  isValidRelativeStoragePath,
  MEDIA_UNAVAILABLE_MESSAGE,
  sanitizeDisplayImageUrl,
} from './mediaAvailability';
import { UnavailableMediaProvider } from '../services/media/UnavailableMediaProvider';
import { isPlaceholderMediaRef, normalizeDirectMediaUrl } from '../services/media/mediaFormats';
import { mapEpisodeRow as mapClientEpisodeRow } from '../services/supabase/mappers';
import { mapEpisodeRow as mapServerEpisodeRow } from '../../api/_lib/dbMappers';

test('isLegacyDriveUrl detects deprecated Google Drive hosts and prefixes while allowing CDN/S3 URLs', () => {
  assert.equal(isLegacyDriveUrl('https://drive.google.com/file/d/1abc123/view'), true);
  assert.equal(isLegacyDriveUrl('https://docs.google.com/uc?id=1abc123'), true);
  assert.equal(isLegacyDriveUrl('https://lh3.googleusercontent.com/d/1abc123'), true);
  assert.equal(isLegacyDriveUrl('https://drive.usercontent.google.com/download?id=1abc'), true);
  assert.equal(isLegacyDriveUrl('https://www.googleapis.com/drive/v3/files/1abc'), true);
  assert.equal(isLegacyDriveUrl('drive:1abc123'), true);

  assert.equal(isLegacyDriveUrl('https://cdn.dhruvtales.com/audio/story-1/ep-1.mp3'), false);
  assert.equal(isLegacyDriveUrl('https://s3.us-west-004.backblazeb2.com/bucket/ep-1.mp3'), false);
  assert.equal(isLegacyDriveUrl('audio/story-1/ep-1.mp3'), false);
  assert.equal(isLegacyDriveUrl(''), false);
  assert.equal(isLegacyDriveUrl(null), false);
});

test('unavailable provider & media ref checks distinguish legacy Drive records from valid B2/S3 media', () => {
  assert.equal(isUnavailableMediaProvider('drive'), true);
  assert.equal(isUnavailableMediaProvider('unavailable'), true);
  assert.equal(isUnavailableMediaProvider('s3'), false);
  assert.equal(isUnavailableMediaProvider('demo'), false);

  assert.equal(
    isMediaRefUnavailable({ provider: 'unavailable', id: 'legacy-123', type: 'audio' }),
    true
  );
  assert.equal(
    isMediaRefUnavailable({
      provider: 'demo',
      id: 'https://drive.google.com/file/d/abc/view',
      type: 'video',
    }),
    true
  );
  assert.equal(
    isMediaRefUnavailable({ provider: 's3', id: 'audio/story-1/ep-1.mp3', type: 'audio' }),
    false
  );

  // Episode with only legacy unavailable media
  const unavailableEp = {
    mediaRef: { provider: 'unavailable' as const, id: 'legacy-1', type: 'audio' as const },
    audioRef: { provider: 'unavailable' as const, id: 'legacy-1', type: 'audio' as const },
    videoMediaRef: { provider: 'unavailable' as const, id: 'legacy-2', type: 'video' as const },
  };
  assert.equal(isEpisodeMediaUnavailable(unavailableEp), true);
  assert.equal(hasAnyUnavailableEpisodeMedia(unavailableEp), true);

  // Episode where audio was replaced with B2/S3 but optional video is still legacy unavailable
  const partiallyReplacedEp = {
    mediaRef: { provider: 's3' as const, id: 'audio/story-1/ep-1-v2.mp3', type: 'audio' as const },
    audioRef: { provider: 's3' as const, id: 'audio/story-1/ep-1-v2.mp3', type: 'audio' as const },
    videoMediaRef: { provider: 'unavailable' as const, id: 'legacy-video', type: 'video' as const },
  };
  assert.equal(isEpisodeMediaUnavailable(partiallyReplacedEp), false);
  assert.equal(hasAnyUnavailableEpisodeMedia(partiallyReplacedEp), true);

  // Fully replaced B2/S3 episode
  const replacedEp = {
    mediaRef: { provider: 's3' as const, id: 'audio/story-1/ep-1-v2.mp3', type: 'audio' as const },
    audioRef: { provider: 's3' as const, id: 'audio/story-1/ep-1-v2.mp3', type: 'audio' as const },
    videoMediaRef: { provider: 's3' as const, id: 'video/story-1/ep-1-v2.mp4', type: 'video' as const },
  };
  assert.equal(isEpisodeMediaUnavailable(replacedEp), false);
  assert.equal(hasAnyUnavailableEpisodeMedia(replacedEp), false);
});

test('sanitizeDisplayImageUrl blocks Drive thumbnail URLs and preserves valid HTTPS/relative images', () => {
  assert.equal(sanitizeDisplayImageUrl('https://drive.google.com/uc?id=1abc'), undefined);
  assert.equal(sanitizeDisplayImageUrl('https://lh3.googleusercontent.com/d/1abc'), undefined);
  assert.equal(
    sanitizeDisplayImageUrl('https://cdn.dhruvtales.com/thumbnails/s1/cover.webp'),
    'https://cdn.dhruvtales.com/thumbnails/s1/cover.webp'
  );
  assert.equal(sanitizeDisplayImageUrl('/covers/mythology.webp'), '/covers/mythology.webp');
});

test('isValidRelativeStoragePath accepts exact Dhruv-Tales structured paths and rejects legacy/traversal/URLs', () => {
  assert.equal(
    isValidRelativeStoragePath('Dhruv-Tales/creator_48291037564/story-one_k7m4p9q2/ep-1/audio/ep-1-v1.mp3'),
    true
  );
  assert.equal(
    isValidRelativeStoragePath('Dhruv-Tales/admin_48291037564/story-one_k7m4p9q2/ep-1/video/ep-1-v2.mp4'),
    true
  );
  assert.equal(
    isValidRelativeStoragePath('Dhruv-Tales/creator_48291037564/story-one_k7m4p9q2/k7m4p9q2_trailer/trailer-v1.webm'),
    true
  );
  assert.equal(
    isValidRelativeStoragePath('Dhruv-Tales/creator_48291037564/story-one_k7m4p9q2/ep-1/demo/ep-1-demo-v1.m4a'),
    true
  );
  assert.equal(
    isValidRelativeStoragePath('Dhruv-Tales/creator_48291037564/story-one_k7m4p9q2/cover/cover-v1.webp'),
    true
  );

  assert.equal(isValidRelativeStoragePath('audio/story-1/ep-1.mp3'), false);
  assert.equal(isValidRelativeStoragePath('../secret/file.mp3'), false);
  assert.equal(isValidRelativeStoragePath('https://cdn.example.com/audio/s1/ep1.mp3'), false);
  assert.equal(isValidRelativeStoragePath('unknown/story-1/ep-1.mp3'), false);
});

test('client & server mappers preserve legacy Drive episode records as unavailable without losing IDs or pricing', () => {
  const legacyRow = {
    id: 'ep-legacy-42',
    story_id: 'story-1',
    creator_owner_uid: 'user-owner',
    episode_number: 4,
    title: 'Lost Chapter',
    title_hi: 'खोया अध्याय',
    duration_sec: 320,
    price_stars: 15,
    media_ref: { provider: 'drive', id: '1legacyDriveFileId123', type: 'audio' },
    audio_ref: { provider: 'drive', id: '1legacyDriveFileId123', type: 'audio' },
    video_media_ref: { provider: 'demo', id: 'https://drive.google.com/file/d/xyz/view', type: 'video' },
  };

  const clientEp = mapClientEpisodeRow(legacyRow);
  const serverEp = mapServerEpisodeRow(legacyRow);

  for (const ep of [clientEp, serverEp]) {
    assert.equal(ep.id, 'ep-legacy-42');
    assert.equal(ep.storyId, 'story-1');
    assert.equal(ep.priceCoins, 15);
    assert.equal(ep.mediaRef.provider, 'unavailable');
    assert.equal(ep.audioRef?.provider, 'unavailable');
    assert.equal(ep.videoMediaRef?.provider, 'unavailable');
    assert.equal(isEpisodeMediaUnavailable(ep), true);
  }
});

test('UnavailableMediaProvider never performs network calls and rejects cleanly with Media unavailable message', async () => {
  const provider = new UnavailableMediaProvider();
  const ref = { provider: 'unavailable' as const, id: 'legacy-123', type: 'audio' as const };
  assert.equal(await provider.checkAccess(ref, null), false);
  await assert.rejects(() => provider.getPlaybackUrl(ref, null), {
    message: MEDIA_UNAVAILABLE_MESSAGE,
  });
  assert.equal(normalizeDirectMediaUrl('https://drive.google.com/file/d/abc/view'), null);
  assert.equal(isPlaceholderMediaRef(ref), true);
});
