import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { generateMediaAssetId } from '../../utils/identityRules.js';
import type { Episode, UserProfile } from '../../types/index.js';
import {
  buildPlaybackCacheKey,
  createS3PlaybackController,
} from './S3MediaProvider.js';
import { uploadMediaDirectToStorage } from './storageUploadClient.js';

const CREATOR_UID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SLOT_AUDIO = 'Dhruv-Tales/dhruv-studio_48291037564/mahabharat_k7m4p9q2/ep-1/audio/';
const SLOT_VIDEO = 'Dhruv-Tales/dhruv-studio_48291037564/mahabharat_k7m4p9q2/ep-1/video/';

describe('Phase 3.1 — Client media cache invalidation and retry cleanup', () => {
  it('isolates audio vs video playback caches and invalidates on replaced object identity', async () => {
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;

    const controller = createS3PlaybackController({
      nowMs: () => 1_000_000,
      resolveUrl: (u) => u,
      fetchJson: async (_path, init) => {
        fetchCalls += 1;
        const body = JSON.parse(String(init?.body ?? '{}')) as { format?: string };
        return {
          ok: true,
          status: 200,
          unreachable: false,
          serverNotConfigured: false,
          data: {
            ok: true,
            url: `https://cdn.example.net/${body.format}/call-${fetchCalls}`,
            expiresAt: 1_900_000,
            delivery: 'cdn_signed',
          },
        };
      },
    });

    try {
      const user: UserProfile & { banned: boolean } = {
        uid: CREATOR_UID,
        email: 'c@example.com',
        displayName: 'C',
        bio: '',
        preferredLanguage: 'en',
        preferredFormat: 'audio',
        role: 'listener',
        admin: false,
        isDisabled: false,
        warningCount: 0,
        banned: false,
        avatarInitials: 'C',
      };
      const videoPath = `${SLOT_VIDEO}ep-1-v2-${generateMediaAssetId()}.mp4`;
      const audioRef = { provider: 's3' as const, id: `${SLOT_AUDIO}ep-1-v1.mp3`, type: 'audio' as const };
      const oldVideoRef = { provider: 's3' as const, id: `${SLOT_VIDEO}ep-1-v1.mp4`, type: 'video' as const };
      const newVideoRef = { provider: 's3' as const, id: videoPath, type: 'video' as const };
      const ep: Episode = {
        id: 'ep-1',
        storyId: 'story-1',
        creatorOwnerUid: CREATOR_UID,
        episodeNumber: 1,
        title: 'Ep 1',
        titleHi: 'एप 1',
        description: '',
        descriptionHi: '',
        durationSec: 120,
        priceCoins: 0,
        mediaRef: audioRef,
        isEnding: false,
        publishedAt: '2026-01-01T00:00:00Z',
      };

      await controller.getPlaybackUrl(audioRef, user, ep);
      await controller.getPlaybackUrl(oldVideoRef, user, ep);
      assert.equal(fetchCalls, 2);

      // Invalidate ONLY video after replacement — audio cache remains warm
      controller.invalidate('ep-1', 'video');
      await controller.getPlaybackUrl(audioRef, user, ep);
      assert.equal(fetchCalls, 2, 'Audio cache must remain intact after video replacement');

      // Replaced object identity yields distinct cache key and fetches fresh URL
      assert.notEqual(
        buildPlaybackCacheKey(oldVideoRef, user, ep),
        buildPlaybackCacheKey(newVideoRef, user, ep)
      );
      const refreshedVideo = await controller.getPlaybackUrl(newVideoRef, user, ep);
      assert.equal(fetchCalls, 3);
      assert.ok(refreshedVideo.url.includes('call-3'));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('clears pending retry state on HTTP 409 stale_upload_superseded so next upload starts fresh', async () => {
    const originalFetch = globalThis.fetch;
    const originalXhr = globalThis.XMLHttpRequest;
    let uploadUrlCalls = 0;
    let confirmCalls = 0;

    class MockXHR {
      upload: { onprogress?: (ev: { lengthComputable: boolean; loaded: number; total: number }) => void } = {};
      onload?: () => void;
      status = 200;
      open() {}
      setRequestHeader() {}
      send(file: File) {
        this.upload.onprogress?.({ lengthComputable: true, loaded: file.size, total: file.size });
        this.onload?.();
      }
    }

    globalThis.XMLHttpRequest = MockXHR as unknown as typeof XMLHttpRequest;
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.endsWith('/api/storage/upload-url')) {
        uploadUrlCalls += 1;
        return new Response(
          JSON.stringify({
            ok: true,
            objectPath: `${SLOT_AUDIO}ep-1-v2-stale000${uploadUrlCalls}abc.mp3`,
            allocationToken: `alloc-tok-${uploadUrlCalls}`,
            uploadUrl: 'https://s3.us-east-005.backblazeb2.com/test',
            headers: { 'Content-Type': 'audio/mpeg' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.endsWith('/api/storage/confirm-upload')) {
        confirmCalls += 1;
        if (confirmCalls === 1) {
          assert.equal(body.allocationToken, 'alloc-tok-1');
          return new Response(
            JSON.stringify({
              ok: false,
              code: 'stale_upload_superseded',
              error: 'A newer upload is already active.',
            }),
            { status: 409, headers: { 'content-type': 'application/json' } }
          );
        }
        assert.equal(body.allocationToken, 'alloc-tok-2');
        return new Response(
          JSON.stringify({
            ok: true,
            objectPath: body.objectPath,
            mediaRef: { provider: 's3', id: body.objectPath, type: 'audio' },
            sizeBytes: 128,
            mimeType: 'audio/mpeg',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    try {
      const file = new File([new Uint8Array(128)], 'ep-stale-test.mp3', {
        type: 'audio/mpeg',
        lastModified: 1700000001234,
      });

      await assert.rejects(
        () =>
          uploadMediaDirectToStorage({
            file,
            storyId: 'story-1',
            episodeId: 'ep-1',
            category: 'audio',
          }),
        /newer upload is already active/i
      );

      // Next upload allocates a brand-new upload-url & allocationToken instead of replaying stale one
      const second = await uploadMediaDirectToStorage({
        file,
        storyId: 'story-1',
        episodeId: 'ep-1',
        category: 'audio',
      });
      assert.equal(uploadUrlCalls, 2);
      assert.equal(confirmCalls, 2);
      assert.ok(second.objectPath.includes('stale0002abc'));
    } finally {
      globalThis.fetch = originalFetch;
      globalThis.XMLHttpRequest = originalXhr;
    }
  });
});
