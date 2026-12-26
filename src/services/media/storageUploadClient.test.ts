import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { uploadMediaDirectToStorage } from './storageUploadClient';

describe('uploadMediaDirectToStorage duplicate-upload prevention', () => {
  it('reuses the original authorized objectPath when retrying after confirm-upload fails', async () => {
    const originalFetch = globalThis.fetch;
    const originalXhr = globalThis.XMLHttpRequest;

    const apiCalls: Array<{ path: string; body?: Record<string, unknown> }> = [];
    let putCount = 0;
    let confirmAttempts = 0;

    class MockXHR {
      upload: { onprogress?: (ev: { lengthComputable: boolean; loaded: number; total: number }) => void } = {};
      onload?: () => void;
      onerror?: () => void;
      onabort?: () => void;
      status = 200;
      open() {}
      setRequestHeader() {}
      send(file: File) {
        putCount++;
        this.upload.onprogress?.({ lengthComputable: true, loaded: file.size, total: file.size });
        this.onload?.();
      }
    }

    globalThis.XMLHttpRequest = MockXHR as unknown as typeof XMLHttpRequest;
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      const parsedBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      apiCalls.push({ path: url, body: parsedBody });

      if (url.endsWith('/api/storage/upload-url')) {
        return new Response(
          JSON.stringify({
            ok: true,
            objectPath: 'audio/story-retry/ep-1-original.mp3',
            uploadUrl: 'https://s3.us-east-005.backblazeb2.com/dhruv-tales-media-2026/audio/story-retry/ep-1-original.mp3?X-Amz-Signature=abc',
            headers: { 'Content-Type': 'audio/mpeg' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.endsWith('/api/storage/confirm-upload')) {
        confirmAttempts++;
        if (confirmAttempts === 1) {
          return new Response(
            JSON.stringify({ code: 'metadata_failed', error: 'Temporary verification failure' }),
            { status: 502, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            objectPath: parsedBody?.objectPath,
            mediaRef: { provider: 's3', id: parsedBody?.objectPath, type: 'audio' },
            sizeBytes: 128,
            mimeType: 'audio/mpeg',
            detectedFormat: 'mp3',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      return new Response(JSON.stringify({ ok: false }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      const file = new File([new Uint8Array(128)], 'episode-retry.mp3', {
        type: 'audio/mpeg',
        lastModified: 1700000000000,
      });

      // Attempt 1: upload-url + PUT succeed, confirm-upload fails with 502
      await assert.rejects(
        () =>
          uploadMediaDirectToStorage({
            file,
            storyId: 'story-retry',
            episodeId: 'ep-1',
            category: 'audio',
          }),
        /Temporary verification failure/
      );
      assert.equal(putCount, 1);

      // Attempt 2: skips upload-url & PUT, retries confirm-upload with original objectPath
      const result = await uploadMediaDirectToStorage({
        file,
        storyId: 'story-retry',
        episodeId: 'ep-1',
        category: 'audio',
      });
      assert.equal(putCount, 1);
      assert.equal(confirmAttempts, 2);
      assert.equal(result.objectPath, 'audio/story-retry/ep-1-original.mp3');

      const uploadUrlCalls = apiCalls.filter((c) => c.path.endsWith('/api/storage/upload-url'));
      const confirmCalls = apiCalls.filter((c) => c.path.endsWith('/api/storage/confirm-upload'));
      assert.equal(uploadUrlCalls.length, 1);
      assert.equal(confirmCalls.length, 2);
      assert.equal(confirmCalls[0]?.body?.objectPath, 'audio/story-retry/ep-1-original.mp3');
      assert.equal(confirmCalls[1]?.body?.objectPath, 'audio/story-retry/ep-1-original.mp3');
    } finally {
      globalThis.fetch = originalFetch;
      globalThis.XMLHttpRequest = originalXhr;
    }
  });
});
