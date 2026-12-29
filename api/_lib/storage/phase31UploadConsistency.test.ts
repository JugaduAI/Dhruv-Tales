import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildStructuredStoragePath,
  generateMediaAssetId,
  isValidMediaAssetId,
  parseStructuredStoragePath,
} from '../../../src/utils/identityRules.js';
import { isValidRelativeObjectPath } from './mediaValidation.js';
import {
  getActiveObjectsForSlotPrefix,
  listExistingVersionsForSlotPrefix,
} from './storageTelemetryDb.js';
import { handleStorageApiRequest } from './storageHandlers.js';

const CREATOR_UID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SUPA_URL = 'https://mock-p31.supabase.co';
const TEST_ENV = {
  SUPABASE_URL: SUPA_URL,
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key-1234567890',
  STORAGE_PROVIDER: 'b2',
  STORAGE_ENDPOINT: 'https://s3.us-east-005.backblazeb2.com',
  STORAGE_REGION: 'us-east-005',
  STORAGE_BUCKET: 'dhruv-tales-test',
  STORAGE_ACCESS_KEY: 'test-access-key',
  STORAGE_SECRET_KEY: 'test-secret-key-1234567890',
  MEDIA_SIGNING_SECRET: 'media-signing-secret-p31-1234567890',
};

const SLOT_AUDIO = 'Dhruv-Tales/dhruv-studio_48291037564/mahabharat_k7m4p9q2/ep-1/audio/';
const SLOT_VIDEO = 'Dhruv-Tales/dhruv-studio_48291037564/mahabharat_k7m4p9q2/ep-1/video/';
const MP3_HEADER = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
const MP4_HEADER = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);

function makeSupaBaseHandlers(url: URL) {
  if (url.pathname === '/auth/v1/user') {
    return new Response(JSON.stringify({ id: CREATOR_UID, email: 'creator@example.com' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }
  if (url.pathname === '/rest/v1/profiles') {
    return new Response(
      JSON.stringify([{
        id: CREATOR_UID,
        email: 'creator@example.com',
        role: 'admin',
        user_code: '48291037564',
        banned: false,
        is_disabled: false,
      }]),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }
  if (url.pathname === '/rest/v1/sessions') {
    return new Response(JSON.stringify([]), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }
  if (url.pathname === '/rest/v1/creators') {
    return new Response(
      JSON.stringify([{
        id: 'creator-1',
        name: 'Dhruv Studio',
        folder_slug: 'dhruv-studio_48291037564',
        owner_uid: CREATOR_UID,
      }]),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }
  if (url.pathname === '/rest/v1/stories') {
    return new Response(
      JSON.stringify([{
        id: 'story-1',
        title: 'Mahabharat',
        slug: 'mahabharat',
        folder_id: 'k7m4p9q2',
        creator_id: 'creator-1',
        creator_owner_uid: CREATOR_UID,
        is_deleted: false,
      }]),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }
  if (url.pathname === '/rest/v1/episodes') {
    return new Response(
      JSON.stringify([{ id: 'ep-1', story_id: 'story-1', episode_number: 1 }]),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }
  if (url.pathname === '/rest/v1/storage_settings' || url.pathname === '/rest/v1/storage_usage_daily') {
    return new Response(JSON.stringify([]), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }
  return null;
}

describe('Phase 3.1 — Version Lookup Accuracy & Failure Safety', () => {
  const target = { url: SUPA_URL, serviceRoleKey: 'test-key' };

  it('distinguishes successful empty version lookup from HTTP 503, timeout, malformed, and missing config', async () => {
    const originalFetch = globalThis.fetch;

    try {
      // 1. Successful empty lookup
      globalThis.fetch = (async () =>
        new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch;
      const emptyRes = await listExistingVersionsForSlotPrefix(target, SLOT_AUDIO);
      assert.deepEqual(emptyRes, { ok: true, versions: [] });

      // 2. Successful populated lookup parsing both legacy & assetId paths
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify([
            { object_path: `${SLOT_AUDIO}ep-1-v1.mp3`, version: 1 },
            { object_path: `${SLOT_AUDIO}ep-1-v3-a1b2c3d4e5f60718.mp3`, version: 3 },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )) as typeof fetch;
      const popRes = await listExistingVersionsForSlotPrefix(target, SLOT_AUDIO);
      assert.equal(popRes.ok, true);
      if (popRes.ok) {
        assert.deepEqual(popRes.versions, [1, 1, 3, 3]);
      }

      // 3. HTTP 503
      globalThis.fetch = (async () =>
        new Response('Service Unavailable', { status: 503 })) as typeof fetch;
      const err503 = await listExistingVersionsForSlotPrefix(target, SLOT_AUDIO);
      assert.equal(err503.ok, false);
      if (!err503.ok) {
        assert.equal(err503.code, 'http_error');
        assert.equal(err503.status, 503);
      }

      // 4. Timeout
      globalThis.fetch = (async (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
        })) as typeof fetch;
      const timeoutRes = await listExistingVersionsForSlotPrefix(target, SLOT_AUDIO, { timeoutMs: 60 });
      assert.equal(timeoutRes.ok, false);
      if (!timeoutRes.ok) {
        assert.equal(timeoutRes.code, 'network_or_timeout');
      }

      // 5. Malformed JSON
      globalThis.fetch = (async () =>
        new Response('{not-valid-json', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch;
      const malformedJson = await listExistingVersionsForSlotPrefix(target, SLOT_AUDIO);
      assert.equal(malformedJson.ok, false);
      if (!malformedJson.ok) {
        assert.equal(malformedJson.code, 'malformed_response');
      }

      // 6. Non-array JSON payload
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ message: 'unexpected' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch;
      const nonArray = await listExistingVersionsForSlotPrefix(target, SLOT_AUDIO);
      assert.equal(nonArray.ok, false);
      if (!nonArray.ok) {
        assert.equal(nonArray.code, 'malformed_response');
      }

      // 7. Invalid row inside array
      globalThis.fetch = (async () =>
        new Response(JSON.stringify([null]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch;
      const badRow = await listExistingVersionsForSlotPrefix(target, SLOT_AUDIO);
      assert.equal(badRow.ok, false);
      if (!badRow.ok) {
        assert.equal(badRow.code, 'malformed_response');
      }

      // 8. Missing config
      const missingCfg = await listExistingVersionsForSlotPrefix(null, SLOT_AUDIO);
      assert.equal(missingCfg.ok, false);
      if (!missingCfg.ok) {
        assert.equal(missingCfg.code, 'missing_config');
      }

      // 9. Active objects lookup error guard
      globalThis.fetch = (async () => new Response('fail', { status: 503 })) as typeof fetch;
      const activeErr = await getActiveObjectsForSlotPrefix(target, SLOT_AUDIO);
      assert.equal(activeErr.ok, false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('returns HTTP 503 version_lookup_failed and preserves existing active media on version lookup failure', async () => {
    const originalFetch = globalThis.fetch;
    let patchCalls = 0;
    let deleteCalls = 0;
    let versionFails = true;

    globalThis.fetch = (async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === 's3.us-east-005.backblazeb2.com') {
        if (init?.method === 'DELETE') deleteCalls += 1;
        return new Response('', { status: 200 });
      }
      if (url.pathname === '/rest/v1/storage_objects') {
        if (init?.method === 'PATCH') {
          patchCalls += 1;
          return new Response('', { status: 204 });
        }
        if (versionFails) {
          return new Response('DB overloaded', { status: 503 });
        }
        return new Response(
          JSON.stringify([{ object_path: `${SLOT_AUDIO}ep-1-v1.mp3`, version: 1 }]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      const base = makeSupaBaseHandlers(url);
      if (base) return base;
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      // Failure path: 503 retryable, NO mutation/deletion of existing media
      const failRes = await handleStorageApiRequest(
        'upload-url',
        new Request('https://tales.example.com/api/storage/upload-url', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
          body: JSON.stringify({
            storyId: 'story-1',
            episodeId: 'ep-1',
            fileName: 'replace.mp3',
            contentType: 'audio/mpeg',
            sizeBytes: 1024,
            category: 'audio',
          }),
        }),
        new URL('https://tales.example.com/api/storage/upload-url'),
        TEST_ENV,
        {}
      );
      assert.equal(failRes.status, 503);
      const failData = (await failRes.json()) as { code?: string; retryable?: boolean; objectPath?: string };
      assert.equal(failData.code, 'version_lookup_failed');
      assert.equal(failData.retryable, true);
      assert.equal(failData.objectPath, undefined);
      assert.equal(patchCalls, 0);
      assert.equal(deleteCalls, 0);

      // Retry succeeds once Supabase recovers -> allocates v2-<uniqueAssetId>
      versionFails = false;
      const okRes = await handleStorageApiRequest(
        'upload-url',
        new Request('https://tales.example.com/api/storage/upload-url', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
          body: JSON.stringify({
            storyId: 'story-1',
            episodeId: 'ep-1',
            fileName: 'replace.mp3',
            contentType: 'audio/mpeg',
            sizeBytes: 1024,
            category: 'audio',
          }),
        }),
        new URL('https://tales.example.com/api/storage/upload-url'),
        TEST_ENV,
        {}
      );
      assert.equal(okRes.status, 200);
      const okData = (await okRes.json()) as {
        objectPath: string;
        version: number;
        assetId: string;
        allocationToken: string;
      };
      assert.equal(okData.version, 2);
      assert.equal(isValidMediaAssetId(okData.assetId), true);
      assert.equal(isValidRelativeObjectPath(okData.objectPath), true);
      assert.ok(okData.objectPath.startsWith(`${SLOT_AUDIO}ep-1-v2-`));
      assert.ok(okData.allocationToken.length > 20);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('Phase 3.1 — Collision-Resistant Concurrent Allocation & Stale Completion Guards', () => {
  it('allocates strictly unique immutable object paths for 2 simultaneous and 50 concurrent replacements', async () => {
    const originalFetch = globalThis.fetch;

    globalThis.fetch = (async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/rest/v1/storage_objects') {
        // Every concurrent call sees existing version 1
        return new Response(
          JSON.stringify([{ object_path: `${SLOT_AUDIO}ep-1-v1.mp3`, version: 1 }]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      const base = makeSupaBaseHandlers(url);
      if (base) return base;
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      const requestUpload = async () => {
        const res = await handleStorageApiRequest(
          'upload-url',
          new Request('https://tales.example.com/api/storage/upload-url', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
            body: JSON.stringify({
              storyId: 'story-1',
              episodeId: 'ep-1',
              fileName: 'episode.mp3',
              contentType: 'audio/mpeg',
              sizeBytes: 2048,
              category: 'audio',
            }),
          }),
          new URL('https://tales.example.com/api/storage/upload-url'),
          TEST_ENV,
          {}
        );
        assert.equal(res.status, 200);
        return (await res.json()) as { objectPath: string; version: number; assetId: string };
      };

      // Two simultaneous replacements seeing existing v1
      const [rA, rB] = await Promise.all([requestUpload(), requestUpload()]);
      assert.equal(rA.version, 2);
      assert.equal(rB.version, 2);
      assert.notEqual(rA.objectPath, rB.objectPath);
      assert.notEqual(rA.assetId, rB.assetId);

      // 50 concurrent allocations
      const batch = await Promise.all(Array.from({ length: 50 }, () => requestUpload()));
      const uniquePaths = new Set(batch.map((b) => b.objectPath));
      const uniqueIds = new Set(batch.map((b) => b.assetId));
      assert.equal(uniquePaths.size, 50);
      assert.equal(uniqueIds.size, 50);
      for (const item of batch) {
        assert.equal(isValidRelativeObjectPath(item.objectPath), true);
        const parsed = parseStructuredStoragePath(item.objectPath);
        assert.equal(parsed?.version, 2);
        assert.equal(parsed?.assetId, item.assetId);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('rejects a stale late upload completion (HTTP 409) without overwriting or deleting the newer active asset', async () => {
    const originalFetch = globalThis.fetch;
    const storageRows = new Map<string, { object_path: string; version: number; status: string; created_at: string }>();
    storageRows.set(`${SLOT_AUDIO}ep-1-v1.mp3`, {
      object_path: `${SLOT_AUDIO}ep-1-v1.mp3`,
      version: 1,
      status: 'active',
      created_at: new Date(1_700_000_000_000).toISOString(),
    });
    let b2DeleteCalls = 0;

    globalThis.fetch = (async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === 's3.us-east-005.backblazeb2.com') {
        if (init?.method === 'DELETE') {
          b2DeleteCalls += 1;
          return new Response('', { status: 204 });
        }
        return new Response(MP3_HEADER, {
          status: 206,
          headers: {
            'content-range': `bytes 0-${MP3_HEADER.byteLength - 1}/1024`,
            'content-length': String(MP3_HEADER.byteLength),
            'content-type': 'audio/mpeg',
            etag: '"etag-ok"',
          },
        });
      }
      if (url.pathname === '/rest/v1/storage_objects') {
        const method = init?.method ?? 'GET';
        if (method === 'GET') {
          const like = url.searchParams.get('object_path')?.replace(/^like\./, '').replace(/%$/, '') ?? '';
          const statusEq = url.searchParams.get('status')?.replace(/^eq\./, '');
          const rows = Array.from(storageRows.values()).filter((r) => {
            if (like && !r.object_path.startsWith(like)) return false;
            if (statusEq && r.status !== statusEq) return false;
            return true;
          });
          return new Response(JSON.stringify(rows), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (method === 'POST') {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            object_path: string;
            version: number;
            status: string;
            created_at?: string;
          };
          storageRows.set(body.object_path, {
            object_path: body.object_path,
            version: body.version,
            status: body.status,
            created_at: body.created_at ?? new Date().toISOString(),
          });
          return new Response(JSON.stringify([body]), {
            status: 201,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (method === 'PATCH') {
          const like = url.searchParams.get('object_path')?.replace(/^like\./, '').replace(/%$/, '') ?? '';
          const neq = url.searchParams.get('object_path')?.replace(/^neq\./, '');
          const allParams = url.searchParams.getAll('object_path');
          const prefixParam = allParams.find((p) => p.startsWith('like.'))?.slice(5).replace(/%$/, '') ?? like;
          const neqParam = allParams.find((p) => p.startsWith('neq.'))?.slice(4) ?? neq;
          for (const [k, row] of storageRows.entries()) {
            if (prefixParam && !row.object_path.startsWith(prefixParam)) continue;
            if (neqParam && row.object_path === neqParam) continue;
            if (row.status === 'active') {
              storageRows.set(k, { ...row, status: 'superseded' });
            }
          }
          return new Response('', { status: 204 });
        }
      }
      if (url.pathname === '/rest/v1/rpc/confirm_storage_object_upload') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          p_object_path: string;
          p_version: number;
          p_slot_prefix: string;
          p_issued_at: string;
        };
        const issuedMs = Date.parse(body.p_issued_at);
        const existing = storageRows.get(body.p_object_path);
        if (existing) {
          return new Response(
            JSON.stringify({
              ok: true,
              outcome: existing.status === 'active' ? 'already_active' : 'stale_superseded',
              idempotent: true,
              objectPath: body.p_object_path,
              activeObjectPath: Array.from(storageRows.values()).find(
                (r) => r.object_path.startsWith(body.p_slot_prefix) && r.status === 'active'
              )?.object_path ?? null,
              version: existing.version,
              status: existing.status,
              supersededCount: 0,
              mediaRefSynced: false,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        const newer = Array.from(storageRows.values()).find((r) => {
          if (!r.object_path.startsWith(body.p_slot_prefix) || r.status !== 'active') return false;
          const rMs = Date.parse(r.created_at);
          if (body.p_version < r.version) return true;
          if (body.p_version > r.version) return false;
          if (issuedMs < rMs) return true;
          if (issuedMs > rMs) return false;
          return body.p_object_path < r.object_path;
        });
        if (newer) {
          storageRows.set(body.p_object_path, {
            object_path: body.p_object_path,
            version: body.p_version,
            status: 'superseded',
            created_at: body.p_issued_at,
          });
          return new Response(
            JSON.stringify({
              ok: true,
              outcome: 'stale_superseded',
              idempotent: false,
              objectPath: body.p_object_path,
              activeObjectPath: newer.object_path,
              version: body.p_version,
              status: 'superseded',
              supersededCount: 0,
              mediaRefSynced: false,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        let supersededCount = 0;
        for (const [k, row] of storageRows.entries()) {
          if (!row.object_path.startsWith(body.p_slot_prefix) || row.object_path === body.p_object_path) continue;
          if (row.status === 'active') {
            storageRows.set(k, { ...row, status: 'superseded' });
            supersededCount += 1;
          }
        }
        storageRows.set(body.p_object_path, {
          object_path: body.p_object_path,
          version: body.p_version,
          status: 'active',
          created_at: body.p_issued_at,
        });
        return new Response(
          JSON.stringify({
            ok: true,
            outcome: 'confirmed',
            idempotent: false,
            objectPath: body.p_object_path,
            activeObjectPath: body.p_object_path,
            version: body.p_version,
            status: 'active',
            supersededCount,
            mediaRefSynced: false,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      const base = makeSupaBaseHandlers(url);
      if (base) return base;
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const origNow = Date.now;
    try {
      // Allocate older Upload A at t=1_700_000_010_000
      Date.now = () => 1_700_000_010_000;
      const allocARes = await handleStorageApiRequest(
        'upload-url',
        new Request('https://tales.example.com/api/storage/upload-url', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
          body: JSON.stringify({
            storyId: 'story-1',
            episodeId: 'ep-1',
            fileName: 'old.mp3',
            contentType: 'audio/mpeg',
            sizeBytes: 1024,
            category: 'audio',
          }),
        }),
        new URL('https://tales.example.com/api/storage/upload-url'),
        TEST_ENV,
        {}
      );
      const allocA = (await allocARes.json()) as { objectPath: string; allocationToken: string };

      // Allocate newer Upload B at t=1_700_000_020_000
      Date.now = () => 1_700_000_020_000;
      const allocBRes = await handleStorageApiRequest(
        'upload-url',
        new Request('https://tales.example.com/api/storage/upload-url', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
          body: JSON.stringify({
            storyId: 'story-1',
            episodeId: 'ep-1',
            fileName: 'new.mp3',
            contentType: 'audio/mpeg',
            sizeBytes: 1024,
            category: 'audio',
          }),
        }),
        new URL('https://tales.example.com/api/storage/upload-url'),
        TEST_ENV,
        {}
      );
      const allocB = (await allocBRes.json()) as { objectPath: string; allocationToken: string };

      // Newer Upload B completes FIRST -> becomes active; v1 superseded
      Date.now = () => 1_700_000_025_000;
      const confirmB = await handleStorageApiRequest(
        'confirm-upload',
        new Request('https://tales.example.com/api/storage/confirm-upload', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
          body: JSON.stringify({
            objectPath: allocB.objectPath,
            storyId: 'story-1',
            episodeId: 'ep-1',
            allocationToken: allocB.allocationToken,
          }),
        }),
        new URL('https://tales.example.com/api/storage/confirm-upload'),
        TEST_ENV,
        {}
      );
      assert.equal(confirmB.status, 200);
      assert.equal(storageRows.get(allocB.objectPath)?.status, 'active');
      assert.equal(storageRows.get(`${SLOT_AUDIO}ep-1-v1.mp3`)?.status, 'superseded');

      // Stale Upload A completes LATE -> rejected with 409; recorded as superseded; B remains active; 0 B2 deletes
      Date.now = () => 1_700_000_030_000;
      const confirmA = await handleStorageApiRequest(
        'confirm-upload',
        new Request('https://tales.example.com/api/storage/confirm-upload', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
          body: JSON.stringify({
            objectPath: allocA.objectPath,
            storyId: 'story-1',
            episodeId: 'ep-1',
            allocationToken: allocA.allocationToken,
          }),
        }),
        new URL('https://tales.example.com/api/storage/confirm-upload'),
        TEST_ENV,
        {}
      );
      assert.equal(confirmA.status, 409);
      const staleData = (await confirmA.json()) as { code?: string; activeObjectPath?: string; superseded?: boolean };
      assert.equal(staleData.code, 'stale_upload_superseded');
      assert.equal(staleData.superseded, true);
      assert.equal(staleData.activeObjectPath, allocB.objectPath);
      assert.equal(storageRows.get(allocB.objectPath)?.status, 'active');
      assert.equal(storageRows.get(allocA.objectPath)?.status, 'superseded');
      assert.equal(b2DeleteCalls, 0);
    } finally {
      Date.now = origNow;
      globalThis.fetch = originalFetch;
    }
  });

  it('isolates audio and video replacements and invalidates only replaced format cache', async () => {
    const originalFetch = globalThis.fetch;
    const patchedPrefixes: string[] = [];

    globalThis.fetch = (async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === 's3.us-east-005.backblazeb2.com') {
        return new Response(MP4_HEADER, {
          status: 206,
          headers: {
            'content-range': `bytes 0-${MP4_HEADER.byteLength - 1}/4096`,
            'content-length': String(MP4_HEADER.byteLength),
            'content-type': 'video/mp4',
            etag: '"vid-etag"',
          },
        });
      }
      if (url.pathname === '/rest/v1/storage_objects') {
        if (init?.method === 'PATCH') {
          patchedPrefixes.push(url.search);
          return new Response('', { status: 204 });
        }
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.pathname === '/rest/v1/rpc/confirm_storage_object_upload') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          p_object_path: string;
          p_slot_prefix: string;
          p_version: number;
        };
        patchedPrefixes.push(encodeURIComponent(body.p_slot_prefix));
        return new Response(
          JSON.stringify({
            ok: true,
            outcome: 'confirmed',
            idempotent: false,
            objectPath: body.p_object_path,
            activeObjectPath: body.p_object_path,
            version: body.p_version,
            status: 'active',
            supersededCount: 0,
            mediaRefSynced: false,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      const base = makeSupaBaseHandlers(url);
      if (base) return base;
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      const videoPath = `${SLOT_VIDEO}ep-1-v2-${generateMediaAssetId()}.mp4`;
      const confirmVid = await handleStorageApiRequest(
        'confirm-upload',
        new Request('https://tales.example.com/api/storage/confirm-upload', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
          body: JSON.stringify({ objectPath: videoPath, storyId: 'story-1', episodeId: 'ep-1' }),
        }),
        new URL('https://tales.example.com/api/storage/confirm-upload'),
        TEST_ENV,
        {}
      );
      assert.equal(confirmVid.status, 200);
      assert.ok(patchedPrefixes.length === 1);
      assert.ok(patchedPrefixes[0].includes(encodeURIComponent(SLOT_VIDEO)));
      assert.ok(!patchedPrefixes[0].includes(encodeURIComponent(SLOT_AUDIO)));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('preserves full backward compatibility with legacy structured media paths and validates new assetId paths', () => {
    const assetId = generateMediaAssetId();
    assert.equal(isValidMediaAssetId(assetId), true);
    assert.equal(assetId.length, 16);

    const legacyPaths = [
      'Dhruv-Tales/dhruv-studio_48291037564/mahabharat_k7m4p9q2/cover/cover-v1.webp',
      'Dhruv-Tales/dhruv-studio_48291037564/mahabharat_k7m4p9q2/k7m4p9q2_trailer/trailer-v1.mp4',
      'Dhruv-Tales/dhruv-studio_48291037564/mahabharat_k7m4p9q2/ep-1/audio/ep-1-v1.mp3',
      'Dhruv-Tales/dhruv-studio_48291037564/mahabharat_k7m4p9q2/ep-2/video/ep-2-v2.mp4',
      'Dhruv-Tales/dhruv-studio_48291037564/mahabharat_k7m4p9q2/ep-1/demo/ep-1-demo-v1.mp3',
    ];
    for (const p of legacyPaths) {
      assert.equal(isValidRelativeObjectPath(p), true, `Legacy path should stay valid: ${p}`);
      const parsed = parseStructuredStoragePath(p);
      assert.ok(parsed);
      assert.equal(parsed.assetId, undefined);
    }

    const newPath = buildStructuredStoragePath({
      creatorFolder: 'dhruv-studio_48291037564',
      storyTitleOrSlug: 'Mahabharat',
      storyFolderId: 'k7m4p9q2',
      purpose: 'audio',
      episodeNumber: 1,
      version: 2,
      assetId,
      ext: 'mp3',
    });
    assert.equal(newPath, `${SLOT_AUDIO}ep-1-v2-${assetId}.mp3`);
    assert.equal(isValidRelativeObjectPath(newPath), true);
    assert.deepEqual(parseStructuredStoragePath(newPath), {
      creatorFolder: 'dhruv-studio_48291037564',
      storyFolder: 'mahabharat_k7m4p9q2',
      storyFolderId: 'k7m4p9q2',
      purpose: 'audio',
      episodeNumber: 1,
      version: 2,
      assetId,
      ext: 'mp3',
    });

    // Reject invalid assetIds / query strings / traversal
    assert.equal(isValidRelativeObjectPath(`${SLOT_AUDIO}ep-1-v2-BAD.mp3`), false);
    assert.equal(isValidRelativeObjectPath(`${SLOT_AUDIO}ep-1-v2-${assetId}.mp3?v=2`), false);
    assert.equal(isValidRelativeObjectPath(`${SLOT_AUDIO}../ep-1-v2-${assetId}.mp3`), false);
  });
});
