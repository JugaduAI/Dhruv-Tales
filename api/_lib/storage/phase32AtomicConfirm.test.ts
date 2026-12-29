import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  confirmStorageObjectAtomic,
  getActiveObjectsForSlotPrefix,
  markPreviousSlotVersionsSuperseded,
  recordStorageObjectInDb,
} from './storageTelemetryDb.js';
import { handleStorageApiRequest } from './storageHandlers.js';
import { generateMediaAssetId } from '../../../src/utils/identityRules.js';

const CREATOR_UID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SUPA_URL = 'https://mock-p32.supabase.co';
const TEST_ENV = {
  SUPABASE_URL: SUPA_URL,
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key-1234567890',
  STORAGE_PROVIDER: 'b2',
  STORAGE_ENDPOINT: 'https://s3.us-east-005.backblazeb2.com',
  STORAGE_REGION: 'us-east-005',
  STORAGE_BUCKET: 'dhruv-tales-test',
  STORAGE_ACCESS_KEY: 'test-access-key',
  STORAGE_SECRET_KEY: 'test-secret-key-1234567890',
  MEDIA_SIGNING_SECRET: 'media-signing-secret-p32-1234567890',
};

const SLOT_EP1_AUDIO = 'Dhruv-Tales/dhruv-studio_48291037564/mahabharat_k7m4p9q2/ep-1/audio/';
const SLOT_EP1_VIDEO = 'Dhruv-Tales/dhruv-studio_48291037564/mahabharat_k7m4p9q2/ep-1/video/';
const SLOT_EP2_AUDIO = 'Dhruv-Tales/dhruv-studio_48291037564/mahabharat_k7m4p9q2/ep-2/audio/';
const MP3_HEADER = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
const MP4_HEADER = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);

interface MockStorageRow {
  object_path: string;
  story_id: string;
  episode_id: string | null;
  category: string;
  version: number;
  status: 'active' | 'superseded' | 'deleted' | 'migrated';
  created_at: string;
  updated_at: string;
}

interface MockEpisodeRow {
  id: string;
  story_id: string;
  episode_number: number;
  is_deleted: boolean;
  media_ref: Record<string, unknown> | null;
  audio_ref: Record<string, unknown> | null;
  video_media_ref: Record<string, unknown> | null;
}

/**
 * Deterministic in-memory simulator mirroring the exact PL/pgSQL semantics of
 * `public.confirm_storage_object_upload` (per-slot async mutex matching
 * `pg_advisory_xact_lock`, rollback snapshot on injected failure, LIKE escaping,
 * idempotency, stale protection, and optional atomic episode media_ref sync).
 *
 * NOTE: This is an isolated mock simulator — NOT a live PostgreSQL instance.
 */
class AtomicConfirmDbSimulator {
  rows = new Map<string, MockStorageRow>();
  episodes = new Map<string, MockEpisodeRow>();
  b2DeleteCount = 0;
  telemetryCallCount = 0;
  private slotQueues = new Map<string, Promise<void>>();

  failNextRpcWith: null | 'http_503' | 'insert_error' | 'supersede_error' | 'unexpected_throw' | 'timeout' | 'malformed' | 'missing_rpc' = null;
  failTelemetry = false;
  activeLookupMode: 'ok' | 'http_503' | 'timeout' | 'malformed_json' | 'non_array' | 'bad_row' = 'ok';
  rpcCallCount = 0;

  constructor() {
    this.episodes.set('ep-1', {
      id: 'ep-1',
      story_id: 'story-1',
      episode_number: 1,
      is_deleted: false,
      media_ref: { provider: 's3', id: `${SLOT_EP1_AUDIO}ep-1-v1.mp3`, type: 'audio' },
      audio_ref: { provider: 's3', id: `${SLOT_EP1_AUDIO}ep-1-v1.mp3`, type: 'audio' },
      video_media_ref: null,
    });
    this.episodes.set('ep-2', {
      id: 'ep-2',
      story_id: 'story-1',
      episode_number: 2,
      is_deleted: false,
      media_ref: null,
      audio_ref: null,
      video_media_ref: null,
    });
  }

  private async withSlotLock<T>(slotPrefix: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.slotQueues.get(slotPrefix) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    this.slotQueues.set(slotPrefix, prev.then(() => gate));
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  getActiveInSlot(slotPrefix: string): MockStorageRow[] {
    return Array.from(this.rows.values()).filter(
      (r) =>
        r.status === 'active' &&
        r.object_path.startsWith(slotPrefix) &&
        !r.object_path.slice(slotPrefix.length).includes('/')
    );
  }

  async executeConfirmRpc(
    payload: {
      p_object_path: string;
      p_story_id: string;
      p_episode_id: string | null;
      p_category: string;
      p_version: number;
      p_slot_prefix: string;
      p_issued_at: string;
      p_sync_media_ref: boolean;
    },
    signal?: AbortSignal | null
  ): Promise<Response> {
    this.rpcCallCount += 1;
    const fault = this.failNextRpcWith;
    this.failNextRpcWith = null;

    if (fault === 'http_503') return new Response('DB unavailable', { status: 503 });
    if (fault === 'unexpected_throw') throw new Error('Simulated socket drop');
    if (fault === 'malformed') return new Response('{broken', { status: 200, headers: { 'content-type': 'application/json' } });
    if (fault === 'missing_rpc') {
      return new Response(
        JSON.stringify({ code: 'PGRST202', message: 'Could not find the function public.confirm_storage_object_upload' }),
        { status: 404, headers: { 'content-type': 'application/json' } }
      );
    }
    if (fault === 'timeout') {
      return new Promise<Response>((_res, rej) => {
        signal?.addEventListener('abort', () => {
          const e = new Error('Aborted');
          e.name = 'AbortError';
          rej(e);
        });
      });
    }

    const dirPrefix = payload.p_object_path.replace(/[^/]+$/, '');
    if (payload.p_slot_prefix && payload.p_slot_prefix !== dirPrefix) {
      return new Response(
        JSON.stringify({ message: 'DT_INVALID:slot_prefix_mismatch:Prefix mismatch' }),
        { status: 400, headers: { 'content-type': 'application/json' } }
      );
    }

    return this.withSlotLock(dirPrefix, async () => {
      // Simulate microtask yield under lock to prove concurrent serialization
      await new Promise((r) => setTimeout(r, 1));

      const snapshotRows = new Map(Array.from(this.rows.entries()).map(([k, v]) => [k, { ...v }]));
      const snapshotEps = new Map(Array.from(this.episodes.entries()).map(([k, v]) => [k, { ...v }]));

      try {
        const existing = this.rows.get(payload.p_object_path);
        if (existing) {
          if (existing.story_id !== payload.p_story_id) {
            return new Response(
              JSON.stringify({ message: 'DT_CONFLICT:object_story_mismatch:Story mismatch' }),
              { status: 409, headers: { 'content-type': 'application/json' } }
            );
          }
          if (existing.status === 'active') {
            return new Response(
              JSON.stringify({
                ok: true,
                outcome: 'already_active',
                idempotent: true,
                objectPath: payload.p_object_path,
                activeObjectPath: payload.p_object_path,
                version: existing.version,
                status: 'active',
                supersededCount: 0,
                mediaRefSynced: false,
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            );
          }
          if (existing.status === 'superseded') {
            const active = this.getActiveInSlot(dirPrefix)[0] ?? null;
            return new Response(
              JSON.stringify({
                ok: true,
                outcome: 'stale_superseded',
                idempotent: true,
                objectPath: payload.p_object_path,
                activeObjectPath: active?.object_path ?? null,
                version: existing.version,
                status: 'superseded',
                supersededCount: 0,
                mediaRefSynced: false,
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            );
          }
        }

        const issuedMs = Date.parse(payload.p_issued_at);
        const activeRows = this.getActiveInSlot(dirPrefix);
        let newest: MockStorageRow | null = null;
        let hasNewer = false;

        for (const row of activeRows) {
          const rMs = Date.parse(row.created_at);
          if (
            !newest ||
            row.version > newest.version ||
            (row.version === newest.version && rMs > Date.parse(newest.created_at)) ||
            (row.version === newest.version && rMs === Date.parse(newest.created_at) && row.object_path > newest.object_path)
          ) {
            newest = row;
          }
          if (
            row.object_path !== payload.p_object_path &&
            (payload.p_version < row.version ||
              (payload.p_version === row.version && issuedMs < rMs) ||
              (payload.p_version === row.version && issuedMs === rMs && payload.p_object_path < row.object_path))
          ) {
            hasNewer = true;
          }
        }

        if (fault === 'insert_error') {
          throw new Error('simulated_insert_failure');
        }

        const nowIso = new Date().toISOString();
        if (hasNewer && newest) {
          this.rows.set(payload.p_object_path, {
            object_path: payload.p_object_path,
            story_id: payload.p_story_id,
            episode_id: payload.p_episode_id,
            category: payload.p_category,
            version: payload.p_version,
            status: 'superseded',
            created_at: payload.p_issued_at,
            updated_at: nowIso,
          });
          return new Response(
            JSON.stringify({
              ok: true,
              outcome: 'stale_superseded',
              idempotent: false,
              objectPath: payload.p_object_path,
              activeObjectPath: newest.object_path,
              version: payload.p_version,
              status: 'superseded',
              supersededCount: 0,
              mediaRefSynced: false,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }

        this.rows.set(payload.p_object_path, {
          object_path: payload.p_object_path,
          story_id: payload.p_story_id,
          episode_id: payload.p_episode_id,
          category: payload.p_category,
          version: payload.p_version,
          status: 'active',
          created_at: payload.p_issued_at,
          updated_at: nowIso,
        });

        // Simulate supersede failure AFTER insert — MUST roll back the insert too!
        if (fault === 'supersede_error') {
          throw new Error('simulated_supersede_failure');
        }

        let supersededCount = 0;
        for (const row of activeRows) {
          if (row.object_path !== payload.p_object_path) {
            this.rows.set(row.object_path, { ...row, status: 'superseded', updated_at: nowIso });
            supersededCount += 1;
          }
        }

        let mediaRefSynced = false;
        if (payload.p_sync_media_ref && !dirPrefix.includes('/demo/') && (payload.p_category === 'audio' || payload.p_category === 'video')) {
          const ep = payload.p_episode_id ? this.episodes.get(payload.p_episode_id) : undefined;
          if (!ep || ep.story_id !== payload.p_story_id || ep.is_deleted) {
            throw new Error('DT_NOT_FOUND:episode_not_found');
          }
          const mediaRef = { provider: 's3', id: payload.p_object_path, type: payload.p_category };
          if (payload.p_category === 'audio') {
            ep.audio_ref = mediaRef;
            ep.media_ref = mediaRef;
          } else {
            ep.video_media_ref = mediaRef;
          }
          mediaRefSynced = true;
        }

        return new Response(
          JSON.stringify({
            ok: true,
            outcome: 'confirmed',
            idempotent: false,
            objectPath: payload.p_object_path,
            activeObjectPath: payload.p_object_path,
            version: payload.p_version,
            status: 'active',
            supersededCount,
            mediaRefSynced,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      } catch (err) {
        // FULL TRANSACTION ROLLBACK
        this.rows = snapshotRows;
        this.episodes = snapshotEps;
        const msg = err instanceof Error ? err.message : 'tx_error';
        if (msg.startsWith('DT_NOT_FOUND:')) {
          return new Response(JSON.stringify({ message: msg }), { status: 404, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ message: 'Transaction rolled back' }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        });
      }
    });
  }

  createFetch(): typeof fetch {
    return (async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === 's3.us-east-005.backblazeb2.com') {
        if (init?.method === 'DELETE') {
          this.b2DeleteCount += 1;
          return new Response(null, { status: 204 });
        }
        const isVideo = url.pathname.endsWith('.mp4') || url.pathname.endsWith('.webm');
        const bytes = isVideo ? MP4_HEADER : MP3_HEADER;
        return new Response(bytes, {
          status: 206,
          headers: {
            'content-range': `bytes 0-${bytes.byteLength - 1}/4096`,
            'content-length': String(bytes.byteLength),
            'content-type': isVideo ? 'video/mp4' : 'audio/mpeg',
            etag: '"etag-p32"',
          },
        });
      }

      if (url.pathname === '/auth/v1/user') {
        return new Response(JSON.stringify({ id: CREATOR_UID, email: 'creator@example.com' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.pathname === '/rest/v1/profiles') {
        return new Response(
          JSON.stringify([{ id: CREATOR_UID, email: 'creator@example.com', role: 'admin', user_code: '48291037564', banned: false, is_disabled: false }]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.pathname === '/rest/v1/sessions') {
        return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.pathname === '/rest/v1/creators') {
        return new Response(
          JSON.stringify([{ id: 'creator-1', name: 'Dhruv Studio', folder_slug: 'dhruv-studio_48291037564', owner_uid: CREATOR_UID }]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.pathname === '/rest/v1/stories') {
        return new Response(
          JSON.stringify([{ id: 'story-1', title: 'Mahabharat', slug: 'mahabharat', folder_id: 'k7m4p9q2', creator_id: 'creator-1', creator_owner_uid: CREATOR_UID, is_deleted: false }]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.pathname === '/rest/v1/episodes') {
        return new Response(
          JSON.stringify(Array.from(this.episodes.values())),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.pathname === '/rest/v1/storage_settings') {
        return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.pathname === '/rest/v1/rpc/increment_storage_usage_daily') {
        this.telemetryCallCount += 1;
        if (this.failTelemetry) {
          return new Response('Telemetry overloaded', { status: 503 });
        }
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/rest/v1/rpc/confirm_storage_object_upload') {
        const body = JSON.parse(String(init?.body ?? '{}'));
        return this.executeConfirmRpc(body, init?.signal);
      }
      if (url.pathname === '/rest/v1/storage_objects') {
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'GET') {
          if (this.activeLookupMode === 'http_503') {
            return new Response('DB overloaded', { status: 503 });
          }
          if (this.activeLookupMode === 'timeout') {
            return new Promise<Response>((_res, rej) => {
              init.signal?.addEventListener('abort', () => {
                const e = new Error('Aborted');
                e.name = 'AbortError';
                rej(e);
              });
            });
          }
          if (this.activeLookupMode === 'malformed_json') {
            return new Response('{invalid', { status: 200, headers: { 'content-type': 'application/json' } });
          }
          if (this.activeLookupMode === 'non_array') {
            return new Response(JSON.stringify({ unexpected: true }), { status: 200, headers: { 'content-type': 'application/json' } });
          }
          if (this.activeLookupMode === 'bad_row') {
            return new Response(JSON.stringify([{ no_path: true }]), { status: 200, headers: { 'content-type': 'application/json' } });
          }
          const prefixParam = url.searchParams.get('object_path')?.replace(/^like\./, '').replace(/%$/, '') ?? '';
          const statusParam = url.searchParams.get('status')?.replace(/^eq\./, '');
          const matched = Array.from(this.rows.values()).filter((r) => {
            if (prefixParam && !r.object_path.startsWith(prefixParam)) return false;
            if (statusParam && r.status !== statusParam) return false;
            return true;
          });
          return new Response(JSON.stringify(matched), { status: 200, headers: { 'content-type': 'application/json' } });
        }
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
  }
}

async function allocateUpload(params: { storyId: string; episodeId?: string; category: 'audio' | 'video'; fileName: string }) {
  const res = await handleStorageApiRequest(
    'upload-url',
    new Request('https://tales.example.com/api/storage/upload-url', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
      body: JSON.stringify({
        storyId: params.storyId,
        episodeId: params.episodeId,
        fileName: params.fileName,
        contentType: params.category === 'video' ? 'video/mp4' : 'audio/mpeg',
        sizeBytes: 1024,
        category: params.category,
      }),
    }),
    new URL('https://tales.example.com/api/storage/upload-url'),
    TEST_ENV,
    {}
  );
  assert.equal(res.status, 200);
  return (await res.json()) as { objectPath: string; allocationToken: string; version: number };
}

async function confirmUpload(params: { objectPath: string; storyId: string; episodeId?: string; allocationToken?: string; syncMediaRef?: boolean }) {
  return handleStorageApiRequest(
    'confirm-upload',
    new Request('https://tales.example.com/api/storage/confirm-upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
      body: JSON.stringify(params),
    }),
    new URL('https://tales.example.com/api/storage/confirm-upload'),
    TEST_ENV,
    {}
  );
}

describe('Phase 3.2 — Active Version Lookup Failure Safety', () => {
  it('rejects stale upload A with HTTP 503 when active version lookup returns HTTP 503, leaving B active and 0 B2 deletes', async () => {
    const db = new AtomicConfirmDbSimulator();
    const origFetch = globalThis.fetch;
    const origNow = Date.now;
    globalThis.fetch = db.createFetch();

    try {
      Date.now = () => 1_700_000_010_000;
      const allocA = await allocateUpload({ storyId: 'story-1', episodeId: 'ep-1', category: 'audio', fileName: 'old.mp3' });

      Date.now = () => 1_700_000_020_000;
      const allocB = await allocateUpload({ storyId: 'story-1', episodeId: 'ep-1', category: 'audio', fileName: 'new.mp3' });

      // B commits cleanly first
      Date.now = () => 1_700_000_025_000;
      const confirmB = await confirmUpload({ ...allocB, storyId: 'story-1', episodeId: 'ep-1' });
      assert.equal(confirmB.status, 200);
      assert.equal(db.rows.get(allocB.objectPath)?.status, 'active');

      // Active version lookup fails with HTTP 503 when older A attempts confirmation
      db.activeLookupMode = 'http_503';
      const rpcCountBefore = db.rpcCallCount;
      Date.now = () => 1_700_000_030_000;
      const confirmA = await confirmUpload({ ...allocA, storyId: 'story-1', episodeId: 'ep-1' });
      assert.equal(confirmA.status, 503);
      const bodyA = (await confirmA.json()) as { ok: boolean; code: string; retryable: boolean };
      assert.equal(bodyA.ok, false);
      assert.equal(bodyA.code, 'active_version_lookup_failed');
      assert.equal(bodyA.retryable, true);

      // B MUST remain active, A NOT activated, ZERO RPC calls, ZERO B2 deletes
      assert.equal(db.rows.get(allocB.objectPath)?.status, 'active');
      assert.equal(db.rows.has(allocA.objectPath), false);
      assert.equal(db.rpcCallCount, rpcCountBefore);
      assert.equal(db.b2DeleteCount, 0);

      // Once DB recovers, retrying A cleanly rejects as stale HTTP 409 without overwriting B
      db.activeLookupMode = 'ok';
      const retryA = await confirmUpload({ ...allocA, storyId: 'story-1', episodeId: 'ep-1' });
      assert.equal(retryA.status, 409);
      assert.equal(db.rows.get(allocB.objectPath)?.status, 'active');
      assert.equal(db.rows.get(allocA.objectPath)?.status, 'superseded');
      assert.equal(db.b2DeleteCount, 0);
    } finally {
      Date.now = origNow;
      globalThis.fetch = origFetch;
    }
  });

  it('fails closed on active version lookup timeout, malformed JSON, non-array, and invalid row payloads', async () => {
    const db = new AtomicConfirmDbSimulator();
    const target = { url: SUPA_URL, serviceRoleKey: 'k' };
    const origFetch = globalThis.fetch;
    globalThis.fetch = db.createFetch();

    try {
      db.activeLookupMode = 'timeout';
      const timeoutRes = await getActiveObjectsForSlotPrefix(target, SLOT_EP1_AUDIO, { timeoutMs: 60 });
      assert.equal(timeoutRes.ok, false);
      if (!timeoutRes.ok) assert.equal(timeoutRes.code, 'network_or_timeout');

      for (const mode of ['malformed_json', 'non_array', 'bad_row'] as const) {
        db.activeLookupMode = mode;
        const badRes = await getActiveObjectsForSlotPrefix(target, SLOT_EP1_AUDIO);
        assert.equal(badRes.ok, false, `Expected failure for mode=${mode}`);
        if (!badRes.ok) assert.equal(badRes.code, 'malformed_response');
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('Phase 3.2 — Write Failures, Rollback & Atomic Confirmation', () => {
  it('never silently swallows HTTP 503 failures in recordStorageObjectInDb or markPreviousSlotVersionsSuperseded', async () => {
    const target = { url: SUPA_URL, serviceRoleKey: 'k' };
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response('DB overloaded', { status: 503 })) as typeof fetch;

    try {
      const writeRes = await recordStorageObjectInDb(target, {
        objectPath: `${SLOT_EP1_AUDIO}ep-1-v2.mp3`,
        storyId: 'story-1',
        episodeId: 'ep-1',
        ownerUid: CREATOR_UID,
        provider: 'backblaze',
        category: 'audio',
        mimeType: 'audio/mpeg',
        sizeBytes: 1024,
        version: 2,
      });
      assert.equal(writeRes.ok, false);
      assert.equal(writeRes.status, 503);

      const supRes = await markPreviousSlotVersionsSuperseded(target, SLOT_EP1_AUDIO, `${SLOT_EP1_AUDIO}ep-1-v2.mp3`);
      assert.equal(supRes.ok, false);
      assert.equal(supRes.status, 503);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('rolls back completely on insert failure, supersede failure, unexpected error, timeout, malformed RPC, or missing RPC', async () => {
    const db = new AtomicConfirmDbSimulator();
    const v1Path = `${SLOT_EP1_AUDIO}ep-1-v1.mp3`;
    db.rows.set(v1Path, {
      object_path: v1Path,
      story_id: 'story-1',
      episode_id: 'ep-1',
      category: 'audio',
      version: 1,
      status: 'active',
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = db.createFetch();

    try {
      const alloc = await allocateUpload({ storyId: 'story-1', episodeId: 'ep-1', category: 'audio', fileName: 'v2.mp3' });

      const faultModes: Array<{ fault: NonNullable<AtomicConfirmDbSimulator['failNextRpcWith']>; expectedCode: string }> = [
        { fault: 'insert_error', expectedCode: 'confirmation_commit_failed' },
        { fault: 'supersede_error', expectedCode: 'confirmation_commit_failed' },
        { fault: 'http_503', expectedCode: 'confirmation_commit_failed' },
        { fault: 'unexpected_throw', expectedCode: 'confirmation_commit_failed' },
        { fault: 'malformed', expectedCode: 'confirmation_commit_failed' },
        { fault: 'missing_rpc', expectedCode: 'confirmation_rpc_missing' },
      ];

      for (const { fault, expectedCode } of faultModes) {
        db.failNextRpcWith = fault;
        const res = await confirmUpload({ ...alloc, storyId: 'story-1', episodeId: 'ep-1' });
        assert.equal(res.status, 503, `Fault ${fault} must return HTTP 503`);
        const body = (await res.json()) as { ok: boolean; code: string; retryable: boolean };
        assert.equal(body.ok, false);
        assert.equal(body.code, expectedCode);
        assert.equal(body.retryable, true);

        // Critical invariant: v1 MUST remain active, zero partial writes, zero B2 deletes
        assert.equal(db.rows.get(v1Path)?.status, 'active', `v1 must stay active after ${fault}`);
        assert.equal(db.rows.has(alloc.objectPath), false, `v2 must be rolled back after ${fault}`);
        assert.equal(db.getActiveInSlot(SLOT_EP1_AUDIO).length, 1);
        assert.equal(db.b2DeleteCount, 0);
      }

      // Direct timeout check on RPC client helper
      db.failNextRpcWith = 'timeout';
      const timedOut = await confirmStorageObjectAtomic(
        { url: SUPA_URL, serviceRoleKey: 'k' },
        {
          objectPath: alloc.objectPath,
          storyId: 'story-1',
          episodeId: 'ep-1',
          ownerUid: CREATOR_UID,
          provider: 'b2',
          category: 'audio',
          mimeType: 'audio/mpeg',
          sizeBytes: 1024,
          version: alloc.version,
          slotPrefix: SLOT_EP1_AUDIO,
          issuedAtIso: new Date().toISOString(),
        },
        { timeoutMs: 60 }
      );
      assert.equal(timedOut.ok, false);
      if (!timedOut.ok) assert.equal(timedOut.code, 'network_or_timeout');
      assert.equal(db.rows.get(v1Path)?.status, 'active');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('isolates optional telemetry failure so committed active media stays intact and succeeds', async () => {
    const db = new AtomicConfirmDbSimulator();
    db.failTelemetry = true;
    const origFetch = globalThis.fetch;
    globalThis.fetch = db.createFetch();

    try {
      const alloc = await allocateUpload({ storyId: 'story-1', episodeId: 'ep-1', category: 'audio', fileName: 'ok.mp3' });
      const telemetryBeforeConfirm = db.telemetryCallCount;
      const res = await confirmUpload({ ...alloc, storyId: 'story-1', episodeId: 'ep-1' });
      assert.equal(res.status, 200);
      assert.equal(db.rows.get(alloc.objectPath)?.status, 'active');
      assert.equal(db.telemetryCallCount, telemetryBeforeConfirm + 1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('Phase 3.2 — Concurrency, Idempotency, Isolation & Legacy Paths', () => {
  it('serializes 2 simultaneous first-upload confirmations so exactly 1 stays active', async () => {
    const db = new AtomicConfirmDbSimulator();
    const origFetch = globalThis.fetch;
    const origNow = Date.now;
    globalThis.fetch = db.createFetch();

    try {
      Date.now = () => 1_700_000_100_000;
      const a = await allocateUpload({ storyId: 'story-1', episodeId: 'ep-1', category: 'audio', fileName: 'a.mp3' });
      Date.now = () => 1_700_000_101_000;
      const b = await allocateUpload({ storyId: 'story-1', episodeId: 'ep-1', category: 'audio', fileName: 'b.mp3' });

      const [resA, resB] = await Promise.all([
        confirmUpload({ ...a, storyId: 'story-1', episodeId: 'ep-1' }),
        confirmUpload({ ...b, storyId: 'story-1', episodeId: 'ep-1' }),
      ]);

      // Depending on which coroutine acquires the advisory lock first:
      // - A first, then B: [200, 200] (B supersedes A)
      // - B first, then A: [200, 409] (A rejected as stale)
      // In BOTH orders the final state is strictly deterministic: B active, A superseded.
      const statuses = [resA.status, resB.status].sort();
      assert.ok(
        (statuses[0] === 200 && statuses[1] === 409) || (statuses[0] === 200 && statuses[1] === 200),
        `Unexpected status pair: ${JSON.stringify(statuses)}`
      );
      const actives = db.getActiveInSlot(SLOT_EP1_AUDIO);
      assert.equal(actives.length, 1);
      assert.equal(actives[0].object_path, b.objectPath);
      assert.equal(db.rows.get(a.objectPath)?.status, 'superseded');
      assert.equal(db.b2DeleteCount, 0);
    } finally {
      Date.now = origNow;
      globalThis.fetch = origFetch;
    }
  });

  it('serializes 50 concurrent confirmations for the same slot with exactly 1 deterministic active winner', async () => {
    const db = new AtomicConfirmDbSimulator();
    const origFetch = globalThis.fetch;
    const origNow = Date.now;
    globalThis.fetch = db.createFetch();

    try {
      const allocations: Array<{ objectPath: string; allocationToken: string; version: number }> = [];
      for (let i = 0; i < 50; i++) {
        Date.now = () => 1_700_000_200_000 + i * 100;
        allocations.push(
          await allocateUpload({ storyId: 'story-1', episodeId: 'ep-1', category: 'audio', fileName: `f-${i}.mp3` })
        );
      }

      // Shuffle order so older & newer allocations race arbitrarily
      const shuffled = [...allocations].reverse();
      await Promise.all(shuffled.map((al) => confirmUpload({ ...al, storyId: 'story-1', episodeId: 'ep-1' })));

      const actives = db.getActiveInSlot(SLOT_EP1_AUDIO);
      assert.equal(actives.length, 1, 'Exactly ONE row may be active after 50 concurrent confirmations');
      assert.equal(actives[0].object_path, allocations[49].objectPath);
      assert.equal(db.rows.size, 50);
      assert.equal(db.b2DeleteCount, 0);
    } finally {
      Date.now = origNow;
      globalThis.fetch = origFetch;
    }
  });

  it('treats duplicate confirmation and lost-response retries as idempotent without double-counting telemetry', async () => {
    const db = new AtomicConfirmDbSimulator();
    const origFetch = globalThis.fetch;
    globalThis.fetch = db.createFetch();

    try {
      const alloc = await allocateUpload({ storyId: 'story-1', episodeId: 'ep-1', category: 'audio', fileName: 'dup.mp3' });
      const telemetryBeforeConfirm = db.telemetryCallCount;

      const first = await confirmUpload({ ...alloc, storyId: 'story-1', episodeId: 'ep-1' });
      assert.equal(first.status, 200);
      const firstBody = (await first.json()) as { idempotent: boolean };
      assert.equal(firstBody.idempotent, false);
      assert.equal(db.telemetryCallCount, telemetryBeforeConfirm + 1);

      const second = await confirmUpload({ ...alloc, storyId: 'story-1', episodeId: 'ep-1' });
      assert.equal(second.status, 200);
      const secondBody = (await second.json()) as { idempotent: boolean; objectPath: string };
      assert.equal(secondBody.idempotent, true);
      assert.equal(secondBody.objectPath, alloc.objectPath);
      assert.equal(db.telemetryCallCount, telemetryBeforeConfirm + 1, 'Telemetry must not double-count on idempotent retry');
      assert.equal(db.getActiveInSlot(SLOT_EP1_AUDIO).length, 1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('isolates different episodes and formats and preserves legacy paths and optional atomic mediaRef sync', async () => {
    const db = new AtomicConfirmDbSimulator();
    const legacyAudio = `${SLOT_EP1_AUDIO}ep-1-v1.mp3`;
    db.rows.set(legacyAudio, {
      object_path: legacyAudio,
      story_id: 'story-1',
      episode_id: 'ep-1',
      category: 'audio',
      version: 1,
      status: 'active',
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = db.createFetch();

    try {
      // Confirm video on ep-1 and audio on ep-2 — ep-1 legacy audio must remain untouched
      const vidPath = `${SLOT_EP1_VIDEO}ep-1-v1-${generateMediaAssetId()}.mp4`;
      const ep2Path = `${SLOT_EP2_AUDIO}ep-2-v1-${generateMediaAssetId()}.mp3`;

      const vidRes = await confirmUpload({ objectPath: vidPath, storyId: 'story-1', episodeId: 'ep-1', syncMediaRef: true });
      const ep2Res = await confirmUpload({ objectPath: ep2Path, storyId: 'story-1', episodeId: 'ep-2', syncMediaRef: true });
      assert.equal(vidRes.status, 200);
      assert.equal(ep2Res.status, 200);

      assert.equal(db.rows.get(legacyAudio)?.status, 'active');
      assert.equal(db.rows.get(vidPath)?.status, 'active');
      assert.equal(db.rows.get(ep2Path)?.status, 'active');
      assert.equal((db.episodes.get('ep-1')?.video_media_ref as { id?: string } | null)?.id, vidPath);
      assert.equal((db.episodes.get('ep-1')?.audio_ref as { id?: string } | null)?.id, legacyAudio);
      assert.equal((db.episodes.get('ep-2')?.audio_ref as { id?: string } | null)?.id, ep2Path);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('verifies Phase 3.2 migration and rollback SQL security and atomicity contracts', () => {
    const migPath = path.resolve('supabase/migrations/20261229143700_phase3_2_atomic_media_confirmation.sql');
    const rbPath = path.resolve('supabase/rollback/20261229143700_phase3_2_atomic_media_confirmation_rollback.sql');
    const sql = fs.readFileSync(migPath, 'utf8');
    const rollback = fs.readFileSync(rbPath, 'utf8');

    assert.match(sql, /pg_advisory_xact_lock/);
    assert.match(sql, /security definer/i);
    assert.match(sql, /set search_path = public, pg_temp/i);
    assert.match(sql, /revoke all on function public\.confirm_storage_object_upload/i);
    assert.match(sql, /from public, anon, authenticated/i);
    assert.match(sql, /grant execute on function public\.confirm_storage_object_upload[\s\S]*to service_role/i);
    assert.match(sql, /escape E'\\\\'/i);
    assert.match(sql, /strpos\(so\.object_path, v_slot_prefix\) = 1/i);
    assert.doesNotMatch(sql, /\bexecute\s+format\b|\bexecute\s+'/i);
    assert.match(rollback, /drop function if exists public\.confirm_storage_object_upload/i);
  });
});
