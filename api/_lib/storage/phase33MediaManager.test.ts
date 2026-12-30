import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  classifySlotKind,
  computeStorageUsageBreakdown,
  detectStorageInconsistencies,
  formatFriendlyMediaLabel,
  formatStorageBytes,
  isEligibleForManualDeletion,
  isEligibleForRestore,
  sanitizeMediaAuditDetails,
} from './mediaManagerPure.js';
import { purgeGcoreCdnPaths } from './cdnPurge.js';
import { deleteMediaAllVersions, listObjectVersionsForKey } from './storageService.js';
import { handleStorageApiRequest } from './storageHandlers.js';
import { resolveStorageConfig } from './storageConfig.js';
import { computeNextAssetVersion } from '../../../src/utils/identityRules.js';

const CREATOR_A_UID = '11111111-1111-4111-8111-111111111111';
const CREATOR_B_UID = '22222222-2222-4222-8222-222222222222';
const LISTENER_UID = '33333333-3333-4333-8333-333333333333';
const ADMIN_UID = '44444444-4444-4444-8444-444444444444';

const OBJ_V1_ID = 'aaaaaaaa-0001-4000-8000-000000000001';
const OBJ_V2_ID = 'aaaaaaaa-0002-4000-8000-000000000002';
const OBJ_ACTIVE_AUDIO_ID = 'aaaaaaaa-0003-4000-8000-000000000003';
const OBJ_VIDEO_ID = 'aaaaaaaa-0004-4000-8000-000000000004';
const OBJ_DELETED_ID = 'aaaaaaaa-0005-4000-8000-000000000005';
const OP_RETRY_ID = 'bbbbbbbb-0001-4000-8000-000000000001';

const SUPA_URL = 'https://mock-p33.supabase.co';
const B2_ENDPOINT = 'https://s3.us-east-005.backblazeb2.com';

const TEST_ENV: Record<string, string> = {
  SUPABASE_URL: SUPA_URL,
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key-phase33-abcdef',
  STORAGE_PROVIDER: 'b2',
  STORAGE_ENDPOINT: B2_ENDPOINT,
  STORAGE_REGION: 'us-east-005',
  STORAGE_BUCKET: 'dhruv-tales-test',
  STORAGE_ACCESS_KEY: 'test-access-key',
  STORAGE_SECRET_KEY: 'test-secret-key-phase33-123456',
  MEDIA_SIGNING_SECRET: 'media-signing-secret-phase33-123456',
};

const EP1_AUDIO_V1 = 'Dhruv-Tales/dhruv-studio_48291037564/mahabharat_k7m4p9q2/ep-1/audio/ep-1-v1.mp3';
const EP1_AUDIO_V2 = 'Dhruv-Tales/dhruv-studio_48291037564/mahabharat_k7m4p9q2/ep-1/audio/ep-1-v2.mp3';
const EP1_AUDIO_V3 = 'Dhruv-Tales/dhruv-studio_48291037564/mahabharat_k7m4p9q2/ep-1/audio/ep-1-v3.mp3';
const EP1_VIDEO_V1 = 'Dhruv-Tales/dhruv-studio_48291037564/mahabharat_k7m4p9q2/ep-1/video/ep-1-v1.mp4';
const EP1_AUDIO_DEL = 'Dhruv-Tales/dhruv-studio_48291037564/mahabharat_k7m4p9q2/ep-1/audio/ep-1-v4.mp3';
const EP1_AUDIO_V1_SIBLING = 'Dhruv-Tales/dhruv-studio_48291037564/mahabharat_k7m4p9q2/ep-1/audio/ep-1-v10.mp3';

interface SimObjRow {
  id: string;
  object_path: string;
  story_id: string;
  episode_id: string | null;
  owner_uid: string | null;
  category: string;
  mime_type: string;
  version: number;
  size_bytes: number | null;
  duration_sec: number | null;
  original_file_name: string | null;
  status: string;
  deletion_error: string | null;
  deletion_attempts: number;
  last_restored_at: string | null;
  created_at: string;
  updated_at: string;
}

interface SimOpRow {
  id: string;
  storage_object_id: string;
  object_path: string;
  story_id: string;
  episode_id: string | null;
  owner_uid: string | null;
  requested_by_uid: string | null;
  category: string;
  version: number;
  size_bytes: number;
  status: string;
  versions_found: number;
  versions_deleted: number;
  delete_markers_removed: number;
  b2_verified_removed: boolean;
  cdn_purge_status: string;
  error_message: string | null;
  attempts: number;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

function createPhase33Harness() {
  const objects = new Map<string, SimObjRow>([
    [
      OBJ_V1_ID,
      {
        id: OBJ_V1_ID,
        object_path: EP1_AUDIO_V1,
        story_id: 'story-a',
        episode_id: 'ep-1',
        owner_uid: CREATOR_A_UID,
        category: 'audio',
        mime_type: 'audio/mpeg',
        version: 1,
        size_bytes: 1_000_000,
        duration_sec: 18,
        original_file_name: 'ep1-old.mp3',
        status: 'superseded',
        deletion_error: null,
        deletion_attempts: 0,
        last_restored_at: null,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
      },
    ],
    [
      OBJ_V2_ID,
      {
        id: OBJ_V2_ID,
        object_path: EP1_AUDIO_V2,
        story_id: 'story-a',
        episode_id: 'ep-1',
        owner_uid: CREATOR_A_UID,
        category: 'audio',
        mime_type: 'audio/mpeg',
        version: 2,
        size_bytes: 1_500_000,
        duration_sec: 22,
        original_file_name: 'ep1-v2.mp3',
        status: 'superseded',
        deletion_error: null,
        deletion_attempts: 0,
        last_restored_at: null,
        created_at: '2026-12-02T10:00:00.000Z',
        updated_at: '2026-12-03T10:00:00.000Z',
      },
    ],
    [
      OBJ_ACTIVE_AUDIO_ID,
      {
        id: OBJ_ACTIVE_AUDIO_ID,
        object_path: EP1_AUDIO_V3,
        story_id: 'story-a',
        episode_id: 'ep-1',
        owner_uid: CREATOR_A_UID,
        category: 'audio',
        mime_type: 'audio/mpeg',
        version: 3,
        size_bytes: 2_000_000,
        duration_sec: 24,
        original_file_name: 'ep1-final.mp3',
        status: 'active',
        deletion_error: null,
        deletion_attempts: 0,
        last_restored_at: null,
        created_at: '2026-12-03T10:00:00.000Z',
        updated_at: '2026-12-03T10:00:00.000Z',
      },
    ],
    [
      OBJ_VIDEO_ID,
      {
        id: OBJ_VIDEO_ID,
        object_path: EP1_VIDEO_V1,
        story_id: 'story-a',
        episode_id: 'ep-1',
        owner_uid: CREATOR_A_UID,
        category: 'video',
        mime_type: 'video/mp4',
        version: 1,
        size_bytes: 5_000_000,
        duration_sec: 30,
        original_file_name: 'ep1-video.mp4',
        status: 'active',
        deletion_error: null,
        deletion_attempts: 0,
        last_restored_at: null,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-01T10:00:00.000Z',
      },
    ],
    [
      OBJ_DELETED_ID,
      {
        id: OBJ_DELETED_ID,
        object_path: EP1_AUDIO_DEL,
        story_id: 'story-a',
        episode_id: 'ep-1',
        owner_uid: CREATOR_A_UID,
        category: 'audio',
        mime_type: 'audio/mpeg',
        version: 0,
        size_bytes: 900_000,
        duration_sec: 12,
        original_file_name: 'ep1-deleted.mp3',
        status: 'deleted',
        deletion_error: null,
        deletion_attempts: 1,
        last_restored_at: null,
        created_at: '2026-11-30T10:00:00.000Z',
        updated_at: '2026-12-01T09:00:00.000Z',
      },
    ],
  ]);

  const ops = new Map<string, SimOpRow>();
  const auditLogs: Array<Record<string, unknown>> = [];
  const b2Versions = new Map<string, Array<{ versionId: string; isDeleteMarker: boolean; size: number }>>([
    [
      EP1_AUDIO_V1,
      [
        { versionId: 'b2-v1-a', isDeleteMarker: false, size: 1_000_000 },
        { versionId: 'b2-dm-a', isDeleteMarker: true, size: 0 },
      ],
    ],
    [EP1_AUDIO_V2, [{ versionId: 'b2-v2-a', isDeleteMarker: false, size: 1_500_000 }]],
    [EP1_AUDIO_V3, [{ versionId: 'b2-v3-a', isDeleteMarker: false, size: 2_000_000 }]],
    [EP1_VIDEO_V1, [{ versionId: 'b2-vid-1', isDeleteMarker: false, size: 5_000_000 }]],
    [EP1_AUDIO_V1_SIBLING, [{ versionId: 'b2-sib-1', isDeleteMarker: false, size: 777 }]],
  ]);

  let b2DenyDelete = false;
  let b2DenyList = false;
  let failFinalizeRpcOnce = false;
  let deletedVersionCalls: string[] = [];
  let episodeAudioRef = EP1_AUDIO_V3;
  let episodeVideoRef = EP1_VIDEO_V1;
  let episodeDurationSec = 24;
  let episodeAudioDurationSec = 24;
  let episodeVideoDurationSec = 30;

  const userProfiles: Record<string, { role: string; is_banned?: boolean; account_status?: string; creator_name?: string; email?: string }> = {
    [CREATOR_A_UID]: { role: 'creator', creator_name: 'Studio A', email: 'a@example.com' },
    [CREATOR_B_UID]: { role: 'creator', creator_name: 'Studio B', email: 'b@example.com' },
    [LISTENER_UID]: { role: 'listener', email: 'listener@example.com' },
    [ADMIN_UID]: { role: 'admin', email: 'admin@example.com' },
  };

  function xmlEscape(s: string): string {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const originalFetch = globalThis.fetch;

  async function runWithMockFetch<T>(fn: () => Promise<T>): Promise<T> {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      const parsed = new URL(urlStr);

      // Mock Backblaze B2 S3 requests
      if (urlStr.startsWith(B2_ENDPOINT)) {
        if (method === 'GET' && parsed.searchParams.has('versions')) {
          if (b2DenyList) {
            return new Response('<Error><Code>AccessDenied</Code><Message>Denied</Message></Error>', { status: 403 });
          }
          const prefix = parsed.searchParams.get('prefix') ?? '';
          const versionBlocks: string[] = [];
          const markerBlocks: string[] = [];
          for (const [key, entries] of b2Versions.entries()) {
            if (!key.startsWith(prefix)) continue;
            for (const entry of entries) {
              if (entry.isDeleteMarker) {
                markerBlocks.push(
                  `<DeleteMarker><Key>${xmlEscape(key)}</Key><VersionId>${entry.versionId}</VersionId><IsLatest>false</IsLatest></DeleteMarker>`
                );
              } else {
                versionBlocks.push(
                  `<Version><Key>${xmlEscape(key)}</Key><VersionId>${entry.versionId}</VersionId><IsLatest>true</IsLatest><Size>${entry.size}</Size></Version>`
                );
              }
            }
          }
          const xml = `<ListVersionsResult><IsTruncated>false</IsTruncated>${versionBlocks.join('')}${markerBlocks.join('')}</ListVersionsResult>`;
          return new Response(xml, { status: 200, headers: { 'Content-Type': 'application/xml' } });
        }

        const bucketPrefix = `/${TEST_ENV.STORAGE_BUCKET}/`;
        const key = decodeURIComponent(
          parsed.pathname.startsWith(bucketPrefix)
            ? parsed.pathname.slice(bucketPrefix.length)
            : parsed.pathname.replace(/^\/+/, '')
        );

        if (method === 'HEAD') {
          const entries = b2Versions.get(key) ?? [];
          const live = entries.find((e) => !e.isDeleteMarker);
          if (!live) return new Response('', { status: 404 });
          return new Response('', {
            status: 200,
            headers: {
              'Content-Length': String(live.size),
              'Content-Type': key.endsWith('.mp4') ? 'video/mp4' : 'audio/mpeg',
              ETag: '"etag-mock"',
            },
          });
        }

        if (method === 'DELETE') {
          if (b2DenyDelete) {
            return new Response('<Error><Code>AccessDenied</Code><Message>No deleteFiles</Message></Error>', { status: 403 });
          }
          const verId = parsed.searchParams.get('versionId');
          deletedVersionCalls.push(`${key}?versionId=${verId ?? ''}`);
          const existing = b2Versions.get(key) ?? [];
          if (verId) {
            const next = existing.filter((e) => e.versionId !== verId);
            if (next.length === 0) b2Versions.delete(key);
            else b2Versions.set(key, next);
          } else {
            b2Versions.delete(key);
          }
          return new Response(null, { status: 204 });
        }

        return new Response('Unhandled B2', { status: 500 });
      }

      // Mock Supabase Auth
      if (urlStr.startsWith(`${SUPA_URL}/auth/v1/user`)) {
        const authHdr = new Headers(init?.headers).get('Authorization') ?? '';
        const token = authHdr.replace(/^Bearer\s+/i, '').trim();
        const uidMap: Record<string, string> = {
          'tok-a': CREATOR_A_UID,
          'tok-b': CREATOR_B_UID,
          'tok-listener': LISTENER_UID,
          'tok-admin': ADMIN_UID,
        };
        const uid = uidMap[token];
        if (!uid) return jsonResponse({ error: 'invalid_jwt' }, 401);
        return jsonResponse({ id: uid, email: userProfiles[uid].email });
      }

      // Mock Supabase REST
      if (urlStr.startsWith(`${SUPA_URL}/rest/v1/`)) {
        const restPath = parsed.pathname.replace(/^\/rest\/v1\//, '');
        const body = init?.body ? JSON.parse(String(init.body)) : {};

        if (restPath === 'profiles' || restPath === 'users') {
          const idEq = parsed.searchParams.get('id')?.replace(/^eq\./, '') ?? '';
          const prof = userProfiles[idEq];
          if (!prof) return jsonResponse([]);
          return jsonResponse([
            {
              id: idEq,
              email: prof.email ?? 'x@example.com',
              role: prof.role,
              display_name: prof.creator_name ?? prof.email,
              is_banned: Boolean(prof.is_banned),
              is_disabled: false,
              account_status: prof.account_status ?? 'active',
            },
          ]);
        }

        if (restPath === 'sessions') {
          return jsonResponse([]);
        }

        if (restPath === 'stories') {
          const idEq = parsed.searchParams.get('id')?.replace(/^eq\./, '');
          const ownerEq = parsed.searchParams.get('creator_owner_uid')?.replace(/^eq\./, '');
          const allStories = [
            {
              id: 'story-a',
              title: 'Mahabharat Tales',
              title_hi: 'महाभारत कथाएँ',
              creator_owner_uid: CREATOR_A_UID,
              creator_id: 'creator-a',
              is_deleted: false,
            },
          ];
          const filtered = allStories.filter((s) => {
            if (idEq && s.id !== idEq) return false;
            if (ownerEq && s.creator_owner_uid !== ownerEq) return false;
            return true;
          });
          return jsonResponse(filtered);
        }

        if (restPath === 'episodes') {
          const allEps = [
            {
              id: 'ep-1',
              story_id: 'story-a',
              episode_number: 1,
              title: 'Opening Chapter',
              title_hi: 'प्रथम अध्याय',
              duration_sec: episodeDurationSec,
              audio_duration_sec: episodeAudioDurationSec,
              video_duration_sec: episodeVideoDurationSec,
              is_deleted: false,
              is_free: true,
              media_ref: { provider: 's3', id: episodeAudioRef, type: 'audio' },
              audio_ref: { provider: 's3', id: episodeAudioRef, type: 'audio' },
              video_media_ref: { provider: 's3', id: episodeVideoRef, type: 'video' },
            },
          ];
          const idEq = parsed.searchParams.get('id')?.replace(/^eq\./, '');
          return jsonResponse(idEq ? allEps.filter((e) => e.id === idEq) : allEps);
        }

        if (restPath === 'storage_objects') {
          const idEq = parsed.searchParams.get('id')?.replace(/^eq\./, '');
          const pathEq = parsed.searchParams.get('object_path')?.replace(/^eq\./, '');
          const ownerEq = parsed.searchParams.get('owner_uid')?.replace(/^eq\./, '');
          const statusFilter = parsed.searchParams.get('status') ?? '';
          const rows = Array.from(objects.values()).filter((r) => {
            if (idEq && r.id !== idEq) return false;
            if (pathEq && r.object_path !== pathEq) return false;
            if (ownerEq && r.owner_uid !== ownerEq) return false;
            if (statusFilter === 'neq.deleted' && r.status === 'deleted') return false;
            return true;
          });
          return jsonResponse(rows);
        }

        if (restPath === 'media_deletion_operations') {
          const idEq = parsed.searchParams.get('id')?.replace(/^eq\./, '');
          const ownerEq = parsed.searchParams.get('owner_uid')?.replace(/^eq\./, '');
          const rows = Array.from(ops.values()).filter((op) => {
            if (idEq && op.id !== idEq) return false;
            if (ownerEq && op.owner_uid !== ownerEq) return false;
            return true;
          });
          return jsonResponse(rows);
        }

        if (restPath === 'audit_logs') {
          if (method === 'POST') {
            auditLogs.push(body);
            return jsonResponse([body], 201);
          }
          return jsonResponse(auditLogs);
        }

        if (restPath === 'rpc/restore_storage_object_version') {
          const targetId = String(body.p_storage_object_id ?? '');
          const actorUid = String(body.p_actor_uid ?? '');
          const actorIsAdmin = Boolean(body.p_actor_is_admin);
          const target = objects.get(targetId);
          if (!target) return jsonResponse({ message: 'DT_NOT_FOUND:object_not_found:Not found' }, 400);
          if (!actorIsAdmin && target.owner_uid !== actorUid) {
            return jsonResponse({ message: 'DT_FORBIDDEN:not_owner:Forbidden' }, 400);
          }
          if (target.status === 'deleted') {
            return jsonResponse({ message: 'DT_CONFLICT:object_not_restorable:Deleted permanently' }, 400);
          }
          if (target.status === 'active') {
            return jsonResponse({
              ok: true,
              idempotent: true,
              storageObjectId: target.id,
              objectPath: target.object_path,
              storyId: target.story_id,
              episodeId: target.episode_id,
              category: target.category,
              version: target.version,
              durationSec: target.duration_sec,
              supersededCount: 0,
              episodeUpdated: false,
            });
          }
          const slotDir = target.object_path.slice(0, target.object_path.lastIndexOf('/') + 1);
          let supersededCount = 0;
          let previousActive: string | null = null;
          for (const row of objects.values()) {
            if (row.id !== target.id && row.object_path.startsWith(slotDir) && row.status === 'active') {
              row.status = 'superseded';
              previousActive = row.object_path;
              supersededCount += 1;
            }
          }
          target.status = 'active';
          target.last_restored_at = '2026-12-29T16:00:00.000Z';
          if (target.category === 'audio') {
            episodeAudioRef = target.object_path;
            if (target.duration_sec) {
              episodeAudioDurationSec = target.duration_sec;
              episodeDurationSec = target.duration_sec;
            }
          } else if (target.category === 'video') {
            episodeVideoRef = target.object_path;
            if (target.duration_sec) {
              episodeVideoDurationSec = target.duration_sec;
            }
          }
          auditLogs.push({
            action: 'media_version_restored',
            target_id: target.id,
            summary: `Restored ${target.category} v${target.version}`,
          });
          return jsonResponse({
            ok: true,
            idempotent: false,
            storageObjectId: target.id,
            objectPath: target.object_path,
            storyId: target.story_id,
            episodeId: target.episode_id,
            category: target.category,
            version: target.version,
            durationSec: target.duration_sec,
            episodeDurationSec,
            previousActiveObjectPath: previousActive,
            supersededCount,
            episodeUpdated: true,
          });
        }

        if (restPath === 'rpc/begin_media_deletion_operation') {
          const targetId = String(body.p_storage_object_id ?? '');
          const actorUid = String(body.p_actor_uid ?? '');
          const actorIsAdmin = Boolean(body.p_actor_is_admin);
          const target = objects.get(targetId);
          if (!target) return jsonResponse({ message: 'DT_NOT_FOUND:object_not_found:Not found' }, 400);
          if (!actorIsAdmin && target.owner_uid !== actorUid) {
            return jsonResponse({ message: 'DT_FORBIDDEN:not_owner:Forbidden' }, 400);
          }
          if (target.status === 'active') {
            return jsonResponse({ message: 'DT_CONFLICT:cannot_delete_active:Active media cannot be deleted.' }, 400);
          }
          if (target.status === 'deleted') {
            return jsonResponse({ ok: true, idempotent: true, alreadyDeleted: true, status: 'deleted' });
          }
          if (target.object_path === episodeAudioRef || target.object_path === episodeVideoRef) {
            return jsonResponse({ message: 'DT_CONFLICT:object_referenced:Still referenced by episode.' }, 400);
          }
          const existingOp = Array.from(ops.values()).find((o) => o.storage_object_id === targetId && o.status !== 'completed');
          const opId = existingOp?.id ?? OP_RETRY_ID;
          const op: SimOpRow = {
            id: opId,
            storage_object_id: target.id,
            object_path: target.object_path,
            story_id: target.story_id,
            episode_id: target.episode_id,
            owner_uid: target.owner_uid,
            requested_by_uid: actorUid,
            category: target.category,
            version: target.version,
            size_bytes: target.size_bytes ?? 0,
            status: existingOp?.status ?? 'pending',
            versions_found: existingOp?.versions_found ?? 0,
            versions_deleted: existingOp?.versions_deleted ?? 0,
            delete_markers_removed: existingOp?.delete_markers_removed ?? 0,
            b2_verified_removed: existingOp?.b2_verified_removed ?? false,
            cdn_purge_status: existingOp?.cdn_purge_status ?? 'pending',
            error_message: existingOp?.error_message ?? null,
            attempts: (existingOp?.attempts ?? 0) + 1,
            created_at: existingOp?.created_at ?? '2026-12-29T16:00:00.000Z',
            updated_at: '2026-12-29T16:00:00.000Z',
            completed_at: null,
          };
          ops.set(opId, op);
          target.status = 'pending_delete';
          target.deletion_attempts += 1;
          return jsonResponse({
            ok: true,
            operationId: opId,
            storageObjectId: target.id,
            objectPath: target.object_path,
            alreadyStorageDeleted: op.b2_verified_removed,
            sizeBytes: target.size_bytes ?? 0,
            category: target.category,
            version: target.version,
            storyId: target.story_id,
            episodeId: target.episode_id,
          });
        }

        if (restPath === 'rpc/finalize_media_deletion_operation') {
          const outcome = String(body.p_outcome ?? '');
          if (failFinalizeRpcOnce && outcome === 'completed') {
            failFinalizeRpcOnce = false;
            return jsonResponse({ message: 'simulated_db_outage' }, 503);
          }
          const opId = String(body.p_operation_id ?? '');
          const op = ops.get(opId);
          if (!op) return jsonResponse({ message: 'DT_NOT_FOUND:operation_not_found:Op not found' }, 400);
          const target = objects.get(op.storage_object_id)!;
          if (typeof body.p_versions_found === 'number') op.versions_found = body.p_versions_found;
          if (typeof body.p_versions_deleted === 'number') op.versions_deleted = body.p_versions_deleted;
          if (typeof body.p_delete_markers_removed === 'number') op.delete_markers_removed = body.p_delete_markers_removed;
          if (typeof body.p_b2_verified_removed === 'boolean') op.b2_verified_removed = body.p_b2_verified_removed;
          if (typeof body.p_cdn_purge_status === 'string') op.cdn_purge_status = body.p_cdn_purge_status;
          op.error_message = typeof body.p_error_message === 'string' ? body.p_error_message : null;
          if (outcome === 'storage_deleted') {
            op.status = 'storage_deleted';
            target.status = 'pending_delete';
          } else if (outcome === 'completed') {
            op.status = 'completed';
            op.completed_at = '2026-12-29T16:00:05.000Z';
            target.status = 'deleted';
            target.deletion_error = null;
          } else {
            op.status = 'failed';
            target.status = 'delete_failed';
            target.deletion_error = op.error_message;
          }
          return jsonResponse({ ok: true, operationId: op.id, status: op.status, storageStatus: target.status });
        }

        return jsonResponse([]);
      }

      return jsonResponse({ error: 'unexpected_url', urlStr }, 500);
    }) as typeof fetch;

    try {
      return await fn();
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  return {
    objects,
    ops,
    auditLogs,
    b2Versions,
    userProfiles,
    getDeletedVersionCalls: () => deletedVersionCalls,
    resetDeletedVersionCalls: () => {
      deletedVersionCalls = [];
    },
    setB2DenyDelete: (v: boolean) => {
      b2DenyDelete = v;
    },
    setB2DenyList: (v: boolean) => {
      b2DenyList = v;
    },
    setFailFinalizeRpcOnce: (v: boolean) => {
      failFinalizeRpcOnce = v;
    },
    setEpisodeAudioRef: (ref: string) => {
      episodeAudioRef = ref;
    },
    getEpisodeState: () => ({
      episodeAudioRef,
      episodeVideoRef,
      episodeDurationSec,
      episodeAudioDurationSec,
      episodeVideoDurationSec,
    }),
    runWithMockFetch,
  };
}

describe('Phase 3.3 — Pure helpers, Quota-Free Analytics & Audit Sanitization', () => {
  it('formats storage sizes cleanly and handles missing sizes honestly', () => {
    assert.equal(formatStorageBytes(null), 'Unknown size');
    assert.equal(formatStorageBytes(0), '0 B');
    assert.equal(formatStorageBytes(1024), '1.00 KB');
    assert.equal(formatStorageBytes(1024 * 1024 * 12.5), '12.5 MB');
  });

  it('classifies slots and builds friendly labels without exposing raw paths', () => {
    assert.equal(classifySlotKind('Dhruv-Tales/s/story/ep-1/audio/v1_abc.mp3'), 'episode');
    assert.equal(classifySlotKind('Dhruv-Tales/s/story/_trailer/audio/v1_abc.mp3'), 'trailer');
    assert.equal(classifySlotKind('Dhruv-Tales/s/story/demo/video/v1_abc.mp4'), 'demo');
    assert.equal(classifySlotKind('Dhruv-Tales/s/story/cover/v1_abc.webp'), 'cover');

    const label = formatFriendlyMediaLabel({
      category: 'audio',
      version: 3,
      episodeNumber: 5,
      objectPath: 'Dhruv-Tales/s/story/ep-5/audio/v3_secretHash999.mp3',
    });
    assert.ok(label.includes('Episode 5 Audio'));
    assert.ok(label.includes('Version 3'));
    assert.ok(!label.includes('secretHash999'));
    assert.ok(!label.includes('Dhruv-Tales/'));
  });

  it('enforces eligibility rules for manual deletion and restore', () => {
    assert.equal(isEligibleForManualDeletion('superseded'), true);
    assert.equal(isEligibleForManualDeletion('delete_failed'), true);
    assert.equal(isEligibleForManualDeletion('active'), false);
    assert.equal(isEligibleForManualDeletion('pending_delete'), false);
    assert.equal(isEligibleForManualDeletion('deleted'), false);

    assert.equal(isEligibleForRestore('superseded'), true);
    assert.equal(isEligibleForRestore('active'), false);
    assert.equal(isEligibleForRestore('deleted'), false);
  });

  it('deduplicates shared paths, excludes deleted, keeps pending_delete/delete_failed, and has ZERO quota fields', () => {
    const breakdown = computeStorageUsageBreakdown([
      { objectPath: 'p/a1.mp3', storyId: 's1', episodeId: 'e1', ownerUid: 'u1', category: 'audio', sizeBytes: 1000, version: 1, status: 'superseded' },
      // Duplicate objectPath with higher-priority status — must not double-count
      { objectPath: 'p/a1.mp3', storyId: 's1', episodeId: 'e1', ownerUid: 'u1', category: 'audio', sizeBytes: 1000, version: 1, status: 'active' },
      { objectPath: 'p/a2.mp3', storyId: 's1', episodeId: 'e1', ownerUid: 'u1', category: 'audio', sizeBytes: 500, version: 2, status: 'superseded' },
      { objectPath: 'p/v1.mp4', storyId: 's1', episodeId: 'e1', ownerUid: 'u1', category: 'video', sizeBytes: 3000, version: 1, status: 'active' },
      { objectPath: 'p/pend.mp3', storyId: 's1', episodeId: 'e1', ownerUid: 'u1', category: 'audio', sizeBytes: 700, version: 3, status: 'pending_delete' },
      { objectPath: 'p/fail.mp3', storyId: 's1', episodeId: 'e1', ownerUid: 'u1', category: 'audio', sizeBytes: 800, version: 4, status: 'delete_failed' },
      { objectPath: 'p/miss.mp3', storyId: 's1', episodeId: 'e1', ownerUid: 'u1', category: 'audio', sizeBytes: null, version: 5, status: 'superseded' },
      { objectPath: 'p/gone.mp3', storyId: 's1', episodeId: 'e1', ownerUid: 'u1', category: 'audio', sizeBytes: 9999, version: 0, status: 'deleted' },
    ]);

    assert.equal(breakdown.activeAudioBytes, 1000);
    assert.equal(breakdown.activeVideoBytes, 3000);
    assert.equal(breakdown.archivedAudioBytes, 500);
    assert.equal(breakdown.pendingDeletionBytes, 1500);
    assert.equal(breakdown.totalUsedBytes, 6000);
    assert.equal(breakdown.reclaimableArchivedBytes, 500);
    assert.equal(breakdown.deletedExcludedCount, 1);
    assert.equal(breakdown.missingSizeCount, 1);

    // Strictly ZERO quota/limit/remaining/percent keys
    const forbidden = /quota|limit|remaining|percent|maxstorage|upgrade/i;
    for (const key of Object.keys(breakdown)) {
      assert.equal(forbidden.test(key), false, `Forbidden quota key found: ${key}`);
    }
  });

  it('strips URLs, tokens, secrets, signatures, and keys from audit details', () => {
    const clean = sanitizeMediaAuditDetails({
      version: 2,
      category: 'audio',
      signedUrl: 'https://cdn.example.com/a.mp3?md5=secret',
      token: 'abc',
      nested: {
        secretKey: 'nope',
        safeNote: 'restored',
        link: 'https://private.example.com/file',
      },
    });
    assert.deepEqual(clean, {
      version: 2,
      category: 'audio',
      nested: { safeNote: 'restored' },
    });
  });

  it('detects reconciliation inconsistencies accurately', () => {
    const issues = detectStorageInconsistencies(
      [
        { objectPath: 'Dhruv-Tales/a/s/ep-1/audio/v1.mp3', storyId: 's', episodeId: 'ep-1', category: 'audio', sizeBytes: 100, version: 1, status: 'active' },
        { objectPath: 'Dhruv-Tales/a/s/ep-1/audio/v2.mp3', storyId: 's', episodeId: 'ep-1', category: 'audio', sizeBytes: null, version: 2, status: 'active' },
        { objectPath: 'Dhruv-Tales/a/s/ep-1/audio/v3.mp3', storyId: 's', episodeId: 'ep-1', category: 'audio', sizeBytes: 200, version: 3, status: 'delete_failed', deletionError: 'B2 403' },
        { objectPath: 'Dhruv-Tales/a/s/ep-1/audio/v4.mp3', storyId: 's', episodeId: 'ep-1', category: 'audio', sizeBytes: 200, version: 4, status: 'pending_delete', updatedAt: '2026-12-01T00:00:00.000Z' },
      ],
      {
        episodeReferencedPaths: [{ storyId: 's', episodeId: 'ep-1', objectPath: 'Dhruv-Tales/a/s/ep-1/audio/ghost.mp3' }],
        nowMs: Date.parse('2026-12-01T01:00:00.000Z'),
      }
    );
    const codes = new Set(issues.map((i) => i.code));
    assert.ok(codes.has('multiple_active_in_slot'));
    assert.ok(codes.has('missing_size_metadata'));
    assert.ok(codes.has('failed_delete_operation'));
    assert.ok(codes.has('stale_pending_delete'));
    assert.ok(codes.has('episode_ref_missing_from_registry'));
  });
});

describe('Phase 3.3 — Targeted Gcore CDN Purge & Versioned B2 Deletion', () => {
  it('returns honest not_configured when Gcore env vars are unset', async () => {
    const res = await purgeGcoreCdnPaths([EP1_AUDIO_V1], {});
    assert.equal(res.status, 'not_configured');
    assert.deepEqual(res.purgedPaths, []);
  });

  it('rejects wildcard/root paths and purges only exact relative paths without leaking API token', async () => {
    let sentBody = '';
    let sentAuth = '';
    const res = await purgeGcoreCdnPaths(
      ['/', '*', '../secret', EP1_AUDIO_V1],
      { GCORE_API_TOKEN: 'gcore-super-secret-token', GCORE_CDN_RESOURCE_ID: '12345' },
      (async (_url, init) => {
        sentBody = String(init?.body ?? '');
        sentAuth = new Headers(init?.headers).get('Authorization') ?? '';
        return new Response('', { status: 200 });
      }) as typeof fetch
    );
    assert.equal(res.status, 'purged');
    assert.equal(sentAuth, 'APIKey gcore-super-secret-token');
    assert.deepEqual(JSON.parse(sentBody), { paths: [`/${EP1_AUDIO_V1}`] });
    assert.ok(!JSON.stringify(res).includes('gcore-super-secret-token'));
  });

  it('lists and deletes ONLY exact-key versions & delete markers (never sibling prefixes)', async () => {
    const harness = createPhase33Harness();
    const config = resolveStorageConfig(TEST_ENV);
    await harness.runWithMockFetch(async () => {
      const listed = await listObjectVersionsForKey({ objectPath: EP1_AUDIO_V1, config });
      assert.equal(listed.ok, true);
      if (listed.ok) {
        assert.equal(listed.versions.length, 1);
        assert.equal(listed.deleteMarkers.length, 1);
      }
      const del = await deleteMediaAllVersions({ objectPath: EP1_AUDIO_V1, config });
      assert.equal(del.ok, true);
      assert.equal(del.verifiedRemoved, true);
      assert.equal(del.versionsDeleted, 1);
      assert.equal(del.deleteMarkersRemoved, 1);
      // Sibling file with longer prefix MUST stay untouched
      assert.equal(harness.b2Versions.has(EP1_AUDIO_V1_SIBLING), true);
      assert.equal(harness.b2Versions.has(EP1_AUDIO_V1), false);
    });
  });

  it('returns actionable B2 permission hint on HTTP 403 and leaves file intact', async () => {
    const harness = createPhase33Harness();
    harness.setB2DenyDelete(true);
    const config = resolveStorageConfig(TEST_ENV);
    await harness.runWithMockFetch(async () => {
      const del = await deleteMediaAllVersions({ objectPath: EP1_AUDIO_V1, config });
      assert.equal(del.ok, false);
      assert.equal(del.verifiedRemoved, false);
      assert.equal(del.httpStatus, 403);
      assert.ok(del.missingPermissionHint?.includes('deleteFiles'));
      assert.equal(harness.b2Versions.has(EP1_AUDIO_V1), true);
    });
  });
});

async function callApi(action: string, request: Request): Promise<Response> {
  return handleStorageApiRequest(action, request, new URL(request.url), TEST_ENV, {});
}

describe('Phase 3.3 — API Security, Restore, Manual Delete & Idempotent Retry', () => {
  it('blocks unauthorized listeners, cross-creator access, and creator admin-analytics access', async () => {
    const harness = createPhase33Harness();
    await harness.runWithMockFetch(async () => {
      // Listener blocked
      const listenerRes = await callApi(
        'media-manager',
        new Request('https://app.example.com/api/storage/media-manager', {
          headers: { Authorization: 'Bearer tok-listener' },
        })
      );
      assert.equal(listenerRes.status, 403);

      // Creator B blocked from Creator A preview/restore/delete
      for (const action of ['archived-preview-url', 'restore-version', 'delete-archived'] as const) {
        const res = await callApi(
          action,
          new Request(`https://app.example.com/api/storage/${action}`, {
            method: 'POST',
            headers: {
              Authorization: 'Bearer tok-b',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(
              action === 'delete-archived'
                ? { storageObjectIds: [OBJ_V1_ID], confirmPermanent: true }
                : action === 'restore-version'
                  ? { storageObjectId: OBJ_V1_ID, expectedRevision: 0 }
                  : { storageObjectId: OBJ_V1_ID }
            ),
          })
        );
        if (action === 'delete-archived') {
          const data = (await res.json()) as { results?: Array<{ ok: boolean; code?: string }> };
          assert.ok(Array.isArray(data.results));
          assert.equal(data.results[0].ok, false);
          assert.equal(data.results[0].code, 'not_owner');
        } else {
          assert.equal(res.status, 403);
        }
      }

      // Creator A blocked from admin-media-analytics
      const adminDenied = await callApi(
        'admin-media-analytics',
        new Request('https://app.example.com/api/storage/admin-media-analytics', {
          headers: { Authorization: 'Bearer tok-a' },
        })
      );
      assert.equal(adminDenied.status, 403);

      // Admin allowed on admin-media-analytics
      const adminOk = await callApi(
        'admin-media-analytics',
        new Request('https://app.example.com/api/storage/admin-media-analytics', {
          headers: { Authorization: 'Bearer tok-admin' },
        })
      );
      assert.equal(adminOk.status, 200);
    });
  });

  it('creator storage-usage exposes zero quota/limit/remaining/percent fields', async () => {
    const harness = createPhase33Harness();
    await harness.runWithMockFetch(async () => {
      const res = await callApi(
        'storage-usage',
        new Request('https://app.example.com/api/storage/storage-usage', {
          headers: { Authorization: 'Bearer tok-a' },
        })
      );
      assert.equal(res.status, 200);
      const payload = JSON.stringify(await res.json());
      assert.equal(/quota|limit|remaining|percent|upgrade/i.test(payload), false);
    });
  });

  it('blocks legacy /api/storage/delete for non-admin creators on managed rows', async () => {
    const harness = createPhase33Harness();
    await harness.runWithMockFetch(async () => {
      const res = await callApi(
        'delete',
        new Request('https://app.example.com/api/storage/delete', {
          method: 'POST',
          headers: {
            Authorization: 'Bearer tok-a',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ objectPath: EP1_AUDIO_V1 }),
        })
      );
      assert.equal(res.status, 409);
      const json = (await res.json()) as { code?: string };
      assert.equal(json.code, 'use_media_manager_delete');
    });
  });

  it('restores older audio v1 safely without touching video, updates duration, and next upload allocates v4', async () => {
    const harness = createPhase33Harness();
    await harness.runWithMockFetch(async () => {
      const res = await callApi(
        'restore-version',
        new Request('https://app.example.com/api/storage/restore-version', {
          method: 'POST',
          headers: {
            Authorization: 'Bearer tok-a',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ storageObjectId: OBJ_V1_ID, expectedRevision: 0 }),
        })
      );
      assert.equal(res.status, 200);
      const data = (await res.json()) as { ok: boolean; durationSec: number; version: number };
      assert.equal(data.ok, true);
      assert.equal(data.version, 1);
      assert.equal(data.durationSec, 18);

      const state = harness.getEpisodeState();
      assert.equal(state.episodeAudioRef, EP1_AUDIO_V1);
      assert.equal(state.episodeDurationSec, 18);
      assert.equal(state.episodeVideoRef, EP1_VIDEO_V1);
      assert.equal(state.episodeVideoDurationSec, 30);

      // Next version allocation still inspects ALL versions (v1..v3) => allocates v4
      const allVersions = Array.from(harness.objects.values())
        .filter((r) => r.category === 'audio')
        .map((r) => r.version);
      assert.equal(computeNextAssetVersion(allVersions), 4);
      assert.ok(harness.auditLogs.length >= 1);
    });
  });

  it('fails restore with 404 when archived B2 file is missing', async () => {
    const harness = createPhase33Harness();
    harness.b2Versions.delete(EP1_AUDIO_V1);
    await harness.runWithMockFetch(async () => {
      const res = await callApi(
        'restore-version',
        new Request('https://app.example.com/api/storage/restore-version', {
          method: 'POST',
          headers: {
            Authorization: 'Bearer tok-a',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ storageObjectId: OBJ_V1_ID, expectedRevision: 0 }),
        })
      );
      assert.equal(res.status, 404);
      const json = (await res.json()) as { code?: string };
      assert.equal(json.code, 'b2_object_missing');
    });
  });

  it('rejects delete without confirmPermanent, blocks active media, and supports recoverable retry after DB outage', async () => {
    const harness = createPhase33Harness();
    await harness.runWithMockFetch(async () => {
      // Missing confirmPermanent
      const noConfirm = await callApi(
        'delete-archived',
        new Request('https://app.example.com/api/storage/delete-archived', {
          method: 'POST',
          headers: { Authorization: 'Bearer tok-a', 'Content-Type': 'application/json' },
          body: JSON.stringify({ storageObjectIds: [OBJ_V1_ID] }),
        })
      );
      assert.equal(noConfirm.status, 400);

      // Active media protected
      const activeRes = await callApi(
        'delete-archived',
        new Request('https://app.example.com/api/storage/delete-archived', {
          method: 'POST',
          headers: { Authorization: 'Bearer tok-a', 'Content-Type': 'application/json' },
          body: JSON.stringify({ storageObjectIds: [OBJ_ACTIVE_AUDIO_ID], confirmPermanent: true }),
        })
      );
      const activeData = (await activeRes.json()) as { results: Array<{ ok: boolean; code?: string }> };
      assert.equal(activeData.results[0].ok, false);
      assert.equal(activeData.results[0].code, 'cannot_delete_active');

      // Bulk delete with partial DB finalize failure after B2 delete
      harness.setFailFinalizeRpcOnce(true);
      const delRes = await callApi(
        'delete-archived',
        new Request('https://app.example.com/api/storage/delete-archived', {
          method: 'POST',
          headers: { Authorization: 'Bearer tok-a', 'Content-Type': 'application/json' },
          body: JSON.stringify({ storageObjectIds: [OBJ_V1_ID], confirmPermanent: true }),
        })
      );
      const delData = (await delRes.json()) as {
        results: Array<{ ok: boolean; recoverable?: boolean; operationId?: string }>;
      };
      assert.equal(delData.results[0].ok, false);
      assert.equal(delData.results[0].recoverable, true);
      assert.equal(harness.b2Versions.has(EP1_AUDIO_V1), false);

      // Retry completes cleanly even though B2 object is already gone
      const retryRes = await callApi(
        'retry-deletion',
        new Request('https://app.example.com/api/storage/retry-deletion', {
          method: 'POST',
          headers: { Authorization: 'Bearer tok-a', 'Content-Type': 'application/json' },
          body: JSON.stringify({ operationId: delData.results[0].operationId }),
        })
      );
      assert.equal(retryRes.status, 200);
      assert.equal(harness.objects.get(OBJ_V1_ID)?.status, 'deleted');
    });
  });

  it('blocks playback-url and archived-preview-url issuance for permanently deleted objects', async () => {
    const harness = createPhase33Harness();
    harness.setEpisodeAudioRef(EP1_AUDIO_DEL);
    await harness.runWithMockFetch(async () => {
      const res = await callApi(
        'playback-url',
        new Request('https://app.example.com/api/storage/playback-url', {
          method: 'POST',
          headers: { Authorization: 'Bearer tok-a', 'Content-Type': 'application/json' },
          body: JSON.stringify({ episodeId: 'ep-1', format: 'audio' }),
        })
      );
      assert.equal(res.status, 404);
      const json = (await res.json()) as { code?: string };
      assert.equal(json.code, 'media_deleted');

      const previewRes = await callApi(
        'archived-preview-url',
        new Request('https://app.example.com/api/storage/archived-preview-url', {
          method: 'POST',
          headers: { Authorization: 'Bearer tok-a', 'Content-Type': 'application/json' },
          body: JSON.stringify({ storageObjectId: OBJ_DELETED_ID }),
        })
      );
      assert.equal(previewRes.status, 404);
      const previewJson = (await previewRes.json()) as { code?: string };
      assert.equal(previewJson.code, 'media_deleted');
    });
  });
});

describe('Phase 3.3 — Static SQL Migration Contract (NOT live Postgres)', () => {
  const migrationPath = path.resolve(
    'supabase/migrations/20261229160500_phase3_3_media_manager_restore_delete.sql'
  );
  const sql = fs.readFileSync(migrationPath, 'utf8');

  it('defines restore-epoch stale guard, service_role-only SECURITY DEFINER RPCs, and zero auto-deletion', () => {
    assert.ok(sql.includes('last_restored_at'));
    assert.ok(sql.includes('pg_advisory_xact_lock'));
    assert.ok(sql.includes('set search_path = public, pg_temp'));
    assert.ok(sql.includes('security definer'));
    assert.ok(sql.includes('grant execute on function public.restore_storage_object_version'));
    assert.ok(sql.includes('to service_role'));
    assert.equal(/\bexecute\s+['"]/i.test(sql), false, 'Dynamic SQL must not exist');
    assert.equal(/pg_cron|cron\.schedule|auto_delete|expires_at/i.test(sql), false, 'No auto-deletion allowed');
  });
});
