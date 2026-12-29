import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { uploadMediaDirectToStorage } from './storageUploadClient.js';

const SLOT_AUDIO = 'Dhruv-Tales/dhruv-studio_48291037564/mahabharat_k7m4p9q2/ep-1/audio/';

describe('Phase 3.2 — Client Confirmation Retry Without Re-uploading Bytes', () => {
  it('reuses exact objectPath and allocationToken without re-uploading bytes after HTTP 503 confirmation failures', async () => {
    const originalFetch = globalThis.fetch;
    const originalXhr = globalThis.XMLHttpRequest;
    let uploadUrlCalls = 0;
    let putCalls = 0;
    let confirmCalls = 0;
    const confirmedPaths: string[] = [];
    const confirmedTokens: string[] = [];

    class MockXHR {
      upload: { onprogress?: (ev: { lengthComputable: boolean; loaded: number; total: number }) => void } = {};
      onload?: () => void;
      status = 200;
      open() {}
      setRequestHeader() {}
      send(file: File) {
        putCalls += 1;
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
            objectPath: `${SLOT_AUDIO}ep-1-v2-retry000${uploadUrlCalls}abc.mp3`,
            allocationToken: `alloc-retry-${uploadUrlCalls}`,
            uploadUrl: 'https://s3.us-east-005.backblazeb2.com/test',
            headers: { 'Content-Type': 'audio/mpeg' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.endsWith('/api/storage/confirm-upload')) {
        confirmCalls += 1;
        confirmedPaths.push(String(body.objectPath));
        confirmedTokens.push(String(body.allocationToken));

        if (confirmCalls === 1) {
          return new Response(
            JSON.stringify({
              ok: false,
              code: 'active_version_lookup_failed',
              retryable: true,
              error: 'Unable to verify currently active media right now. Please retry confirmation without re-uploading.',
            }),
            { status: 503, headers: { 'content-type': 'application/json' } }
          );
        }
        if (confirmCalls === 2) {
          return new Response(
            JSON.stringify({
              ok: false,
              code: 'confirmation_commit_failed',
              retryable: true,
              error: 'Unable to commit verified media metadata right now. Please retry confirmation without re-uploading.',
            }),
            { status: 503, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            idempotent: false,
            objectPath: body.objectPath,
            mediaRef: { provider: 's3', id: body.objectPath, type: 'audio' },
            sizeBytes: 256,
            mimeType: 'audio/mpeg',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    try {
      const file = new File([new Uint8Array(256)], 'ep-retry-503.mp3', {
        type: 'audio/mpeg',
        lastModified: 1700000005678,
      });

      await assert.rejects(
        () => uploadMediaDirectToStorage({ file, storyId: 'story-1', episodeId: 'ep-1', category: 'audio' }),
        /Unable to verify currently active media/i
      );

      await assert.rejects(
        () => uploadMediaDirectToStorage({ file, storyId: 'story-1', episodeId: 'ep-1', category: 'audio' }),
        /Unable to commit verified media metadata/i
      );

      const okRes = await uploadMediaDirectToStorage({ file, storyId: 'story-1', episodeId: 'ep-1', category: 'audio' });
      assert.equal(uploadUrlCalls, 1, 'Must NOT allocate a new upload URL on HTTP 503 retry');
      assert.equal(putCalls, 1, 'Must NOT re-upload file bytes to Backblaze on HTTP 503 retry');
      assert.equal(confirmCalls, 3);
      assert.deepEqual(confirmedPaths, [okRes.objectPath, okRes.objectPath, okRes.objectPath]);
      assert.deepEqual(confirmedTokens, ['alloc-retry-1', 'alloc-retry-1', 'alloc-retry-1']);
    } finally {
      globalThis.fetch = originalFetch;
      globalThis.XMLHttpRequest = originalXhr;
    }
  });
});
