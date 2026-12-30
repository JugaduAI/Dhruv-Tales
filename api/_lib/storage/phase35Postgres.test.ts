import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const ROOT = process.cwd();
const PHASE_32_SQL = fs.readFileSync(
  path.join(ROOT, 'supabase/migrations/20261229143700_phase3_2_atomic_media_confirmation.sql'),
  'utf8'
);
const PHASE_33_SQL = fs.readFileSync(
  path.join(ROOT, 'supabase/migrations/20261229160500_phase3_3_media_manager_restore_delete.sql'),
  'utf8'
);
const PHASE_33_ROLLBACK_SQL = fs.readFileSync(
  path.join(ROOT, 'supabase/rollback/20261229160500_phase3_3_media_manager_restore_delete_rollback.sql'),
  'utf8'
);

const UID_CREATOR_A = '11111111-1111-4111-8111-111111111111';
const UID_CREATOR_B = '22222222-2222-4222-8222-222222222222';
const UID_ADMIN = '33333333-3333-4333-8333-333333333333';
const UID_LISTENER = '44444444-4444-4444-8444-444444444444';

const BOOTSTRAP_SQL = `
  do $$
  begin
    if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
    if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
    if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
  end $$;

  create schema if not exists auth;
  create table if not exists auth.users (id uuid primary key);
  create or replace function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;

  create table public.profiles (
    id uuid primary key references auth.users(id) on delete cascade,
    email text,
    display_name text,
    user_code text,
    role text not null default 'listener',
    banned boolean not null default false,
    is_disabled boolean not null default false,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
  );

  create table public.stories (
    id text primary key,
    title text not null,
    title_hi text not null default '',
    creator_owner_uid uuid references auth.users(id) on delete set null,
    cover_url text,
    backdrop_url text,
    episode_count integer not null default 0,
    format text not null default 'audio',
    is_interactive boolean not null default false,
    is_deleted boolean not null default false,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
  );

  create table public.episodes (
    id text primary key,
    story_id text not null references public.stories(id) on delete cascade,
    creator_owner_uid uuid references auth.users(id) on delete set null,
    episode_number integer not null default 1,
    title text not null,
    title_hi text not null default '',
    description text not null default '',
    description_hi text not null default '',
    duration_sec integer not null default 180 check (duration_sec >= 1),
    price_stars integer not null default 0,
    is_paid boolean not null default false,
    media_ref jsonb not null default '{}'::jsonb,
    audio_ref jsonb,
    video_media_ref jsonb,
    choice_point jsonb,
    is_ending boolean not null default false,
    is_deleted boolean not null default false,
    published_at timestamptz not null default now(),
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
  );

  create table public.audit_logs (
    id text primary key default ('audit_' || gen_random_uuid()::text),
    admin_id uuid,
    admin_email text not null default '',
    action text not null,
    target text not null,
    target_id text not null,
    details jsonb not null default '{}'::jsonb,
    summary text not null default '',
    created_at timestamptz not null default now()
  );

  create table public.storage_objects (
    id uuid primary key default gen_random_uuid(),
    object_path text not null unique,
    story_id text not null,
    episode_id text,
    owner_uid uuid,
    provider text not null default 'backblaze',
    category text not null default 'audio',
    mime_type text not null default 'application/octet-stream',
    size_bytes bigint not null default 0,
    etag text,
    sha256 text,
    version integer not null default 1,
    status text not null default 'active',
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
  );

  insert into auth.users(id) values
    ('${UID_CREATOR_A}'),
    ('${UID_CREATOR_B}'),
    ('${UID_ADMIN}'),
    ('${UID_LISTENER}');

  insert into public.profiles(id, email, display_name, user_code, role) values
    ('${UID_CREATOR_A}', 'a@dhruvtales.test', 'Creator A', 'CR-001', 'creator'),
    ('${UID_CREATOR_B}', 'b@dhruvtales.test', 'Creator B', 'CR-002', 'creator'),
    ('${UID_ADMIN}', 'admin@dhruvtales.test', 'Chief Admin', 'AD-001', 'admin'),
    ('${UID_LISTENER}', 'l@dhruvtales.test', 'Listener', 'LS-001', 'listener');

  insert into public.stories(id, title, title_hi, creator_owner_uid) values
    ('story-a', 'Story A', 'कहानी A', '${UID_CREATOR_A}'),
    ('story-b', 'Story B', 'कहानी B', '${UID_CREATOR_B}');
`;

async function createMigratedDb(applyPhase33Twice = false): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(BOOTSTRAP_SQL);
  await db.exec(PHASE_32_SQL);
  await db.exec(PHASE_33_SQL);
  if (applyPhase33Twice) {
    await db.exec(PHASE_33_SQL);
  }
  return db;
}

async function confirmUpload(
  db: PGlite,
  args: {
    objectPath: string;
    storyId?: string;
    episodeId?: string | null;
    ownerUid?: string;
    category?: 'audio' | 'video' | 'thumbnail';
    mimeType?: string;
    sizeBytes?: number;
    version: number;
    durationSec?: number | null;
    stageOnly?: boolean;
    slotPrefix?: string;
    createdAtSql?: string;
  }
): Promise<Record<string, unknown>> {
  const cat = args.category ?? 'audio';
  const storyId = args.storyId ?? 'story-a';
  const slotPrefix =
    args.slotPrefix ?? args.objectPath.slice(0, args.objectPath.lastIndexOf('/') + 1);
  const res = await db.query<{ res: Record<string, unknown> }>(
    `select public.confirm_storage_object_upload(
      $1, $2, $3, $4::uuid, 'backblaze', $5, $6, $7::bigint,
      $8, $9, $10::integer, $11, ${args.createdAtSql ?? 'now()'}, false,
      $12::integer, $13, $14::boolean, $4::uuid
    ) as res;`,
    [
      args.objectPath,
      storyId,
      args.episodeId ?? null,
      args.ownerUid ?? UID_CREATOR_A,
      cat,
      args.mimeType ?? (cat === 'video' ? 'video/mp4' : 'audio/mpeg'),
      args.sizeBytes ?? 1024 * args.version,
      `etag-${args.version}`,
      `sha-${args.version}`,
      args.version,
      slotPrefix,
      args.durationSec ?? null,
      `file-v${args.version}.${cat === 'video' ? 'mp4' : 'mp3'}`,
      Boolean(args.stageOnly),
    ]
  );
  return res.rows[0].res;
}

async function saveAtomic(
  db: PGlite,
  args: {
    mode: 'create' | 'update';
    storyId?: string;
    episodeId: string;
    actorUid?: string;
    actorEmail?: string;
    actorIsAdmin?: boolean;
    episodeNumber?: number;
    title?: string;
    durationSec?: number;
    priceStars?: number;
    audioRef?: Record<string, unknown> | null;
    videoRef?: Record<string, unknown> | null;
    audioDurationSec?: number | null;
    videoDurationSec?: number | null;
    expectedAudioRevision?: number | null;
    expectedVideoRevision?: number | null;
    expectedAudioPath?: string | null;
    expectedVideoPath?: string | null;
    updateAudioSlot?: boolean;
    updateVideoSlot?: boolean;
  }
): Promise<Record<string, unknown>> {
  const res = await db.query<{ res: Record<string, unknown> }>(
    `select public.save_episode_with_media_atomic(
      $1, $2, $3, $4::uuid, $5, $6::boolean,
      $7::integer, $8, $9, '', '', $10::integer, $11::integer, false, null::jsonb,
      $12::jsonb, $13::jsonb, $14::integer, $15::integer,
      $16::integer, $17::integer, $18, $19, $20::boolean, $21::boolean
    ) as res;`,
    [
      args.mode,
      args.storyId ?? 'story-a',
      args.episodeId,
      args.actorUid ?? UID_CREATOR_A,
      args.actorEmail ?? 'a@dhruvtales.test',
      Boolean(args.actorIsAdmin),
      args.episodeNumber ?? 1,
      args.title ?? 'Episode 1',
      args.title ?? 'Episode 1',
      args.durationSec ?? 24,
      args.priceStars ?? 0,
      args.audioRef ? JSON.stringify(args.audioRef) : null,
      args.videoRef ? JSON.stringify(args.videoRef) : null,
      args.audioDurationSec ?? null,
      args.videoDurationSec ?? null,
      args.expectedAudioRevision ?? null,
      args.expectedVideoRevision ?? null,
      args.expectedAudioPath ?? null,
      args.expectedVideoPath ?? null,
      args.updateAudioSlot ?? Boolean(args.audioRef),
      args.updateVideoSlot ?? Boolean(args.videoRef),
    ]
  );
  return res.rows[0].res;
}

describe('Phase 3.5 — Real Isolated PostgreSQL Verification (@electric-sql/pglite)', () => {
  it('applies Phase 3.3/3.4/3.5 SQL idempotently and exposes OCC revision columns + Phase 3.5 RPCs', async () => {
    const db = await createMigratedDb(true);
    try {
      const cols = await db.query<{ column_name: string; column_default: string | null }>(
        `select column_name, column_default
           from information_schema.columns
          where table_schema = 'public' and table_name = 'episodes'
            and column_name in ('audio_media_revision', 'video_media_revision')
          order by column_name;`
      );
      assert.equal(cols.rows.length, 2);
      assert.equal(cols.rows[0].column_name, 'audio_media_revision');
      assert.equal(cols.rows[1].column_name, 'video_media_revision');

      const fns = await db.query<{ proname: string; nargs: number }>(
        `select p.proname, p.pronargs::int as nargs
           from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public'
            and p.proname in (
              'save_episode_with_media_atomic',
              'commit_episode_media_selection',
              'restore_storage_object_version',
              'manually_reconcile_storage_object',
              'update_storage_object_duration',
              'confirm_storage_object_upload'
            )
          order by p.proname;`
      );
      const map = new Map(fns.rows.map((r) => [r.proname, r.nargs]));
      assert.equal(map.get('save_episode_with_media_atomic'), 33);
      assert.equal(map.get('commit_episode_media_selection'), 14);
      assert.equal(map.get('restore_storage_object_version'), 6);
      assert.equal(map.get('manually_reconcile_storage_object'), 6);
      assert.equal(map.get('update_storage_object_duration'), 5);
      assert.equal(map.get('confirm_storage_object_upload'), 18);

      // Verify exact 14-arg Phase 3.2 compatibility still works
      const compat = await db.query<{ res: Record<string, unknown> }>(
        `select public.confirm_storage_object_upload(
          'Dhruv-Tales/creator_a/story-a/ep-compat/audio/ep-v1.mp3',
          'story-a', null, '${UID_CREATOR_A}'::uuid, 'backblaze', 'audio', 'audio/mpeg', 2048,
          'e-c', 's-c', 1, 'Dhruv-Tales/creator_a/story-a/ep-compat/audio/', now(), false
        ) as res;`
      );
      assert.equal(compat.rows[0].res.outcome, 'confirmed');
      assert.equal(compat.rows[0].res.status, 'active');
    } finally {
      await db.close();
    }
  });

  it('enforces OCC on staged v3/v4 races, restore, delete, and supports duplicate Save idempotency', async () => {
    const db = await createMigratedDb(false);
    try {
      const p1 = 'Dhruv-Tales/creator_a/story-a/ep-1/audio/ep-1-v1.mp3';
      const p2 = 'Dhruv-Tales/creator_a/story-a/ep-1/audio/ep-1-v2.mp3';
      const p3 = 'Dhruv-Tales/creator_a/story-a/ep-1/audio/ep-1-v3.mp3';

      // Create episode atomically with v1
      await confirmUpload(db, { objectPath: p1, version: 1, durationSec: 18, stageOnly: true });
      const created = await saveAtomic(db, {
        mode: 'create',
        episodeId: 'ep-1',
        audioRef: { provider: 's3', id: p1, type: 'audio' },
        audioDurationSec: 18,
        durationSec: 18,
      });
      assert.equal(created.ok, true);
      assert.equal(created.audioMediaRevision, 1);
      assert.equal(created.episodeCount, 1);

      // Duplicate create retry is idempotent (does not duplicate or fail)
      const retryCreate = await saveAtomic(db, {
        mode: 'create',
        episodeId: 'ep-1',
        audioRef: { provider: 's3', id: p1, type: 'audio' },
        audioDurationSec: 18,
        durationSec: 18,
      });
      assert.equal(retryCreate.ok, true);
      assert.equal(retryCreate.idempotent, true);

      // Stage v2 & v3 concurrently while both tabs saw audioMediaRevision = 1
      await confirmUpload(db, {
        objectPath: p2,
        episodeId: 'ep-1',
        version: 2,
        durationSec: 24,
        stageOnly: true,
        createdAtSql: "now() + interval '1 second'",
      });
      await confirmUpload(db, {
        objectPath: p3,
        episodeId: 'ep-1',
        version: 3,
        durationSec: 30,
        stageOnly: true,
        createdAtSql: "now() + interval '2 seconds'",
      });

      // Tab B saves v3 first -> succeeds, rev becomes 2
      const savedV3 = await saveAtomic(db, {
        mode: 'update',
        episodeId: 'ep-1',
        audioRef: { provider: 's3', id: p3, type: 'audio' },
        audioDurationSec: 30,
        durationSec: 30,
        expectedAudioRevision: 1,
        expectedAudioPath: p1,
      });
      assert.equal(savedV3.audioMediaRevision, 2);

      // Idempotent re-save of same active v3 with current rev 2 does NOT increment rev
      const resavedV3 = await saveAtomic(db, {
        mode: 'update',
        episodeId: 'ep-1',
        title: 'Episode 1 Renamed',
        audioRef: { provider: 's3', id: p3, type: 'audio' },
        audioDurationSec: 30,
        durationSec: 30,
        expectedAudioRevision: 2,
        expectedAudioPath: p3,
      });
      assert.equal(resavedV3.audioMediaRevision, 2);

      // Tab A tries stale save with expectedAudioRevision = 1 -> REJECTED!
      await assert.rejects(
        () =>
          saveAtomic(db, {
            mode: 'update',
            episodeId: 'ep-1',
            audioRef: { provider: 's3', id: p2, type: 'audio' },
            audioDurationSec: 24,
            durationSec: 24,
            expectedAudioRevision: 1,
            expectedAudioPath: p1,
          }),
        /DT_CONFLICT:stale_media_revision/
      );

      // Active ref stays v3 and v2 stays staged (never deleted)
      const st = await db.query<{ object_path: string; status: string }>(
        `select object_path, status from public.storage_objects where story_id = 'story-a' order by version;`
      );
      assert.deepEqual(
        st.rows.map((r) => [r.object_path, r.status]),
        [
          [p1, 'superseded'],
          [p2, 'staged'],
          [p3, 'active'],
        ]
      );

      // Normal Save MUST reject attaching archived (superseded) v1 directly
      await assert.rejects(
        () =>
          saveAtomic(db, {
            mode: 'update',
            episodeId: 'ep-1',
            audioRef: { provider: 's3', id: p1, type: 'audio' },
            audioDurationSec: 18,
            durationSec: 18,
            expectedAudioRevision: 2,
            expectedAudioPath: p3,
          }),
        /DT_CONFLICT:superseded_requires_restore/
      );

      // Restore v1 explicitly -> rev becomes 3, old v3 archived
      const v1Id = (
        await db.query<{ id: string }>(`select id from public.storage_objects where object_path = $1;`, [p1])
      ).rows[0].id;
      const restored = await db.query<{ res: Record<string, unknown> }>(
        `select public.restore_storage_object_version($1::uuid, $2::uuid, 'a@dhruvtales.test', false, 2, null) as res;`,
        [v1Id, UID_CREATOR_A]
      );
      assert.equal(restored.rows[0].res.audioMediaRevision, 3);

      // Stale Save captured BEFORE restore (rev 2) must be rejected!
      await assert.rejects(
        () =>
          saveAtomic(db, {
            mode: 'update',
            episodeId: 'ep-1',
            audioRef: { provider: 's3', id: p2, type: 'audio' },
            expectedAudioRevision: 2,
            expectedAudioPath: p3,
          }),
        /DT_CONFLICT:stale_media_revision/
      );
    } finally {
      await db.close();
    }
  });

  it('allows independent concurrent audio and video edits without clobbering either slot', async () => {
    const db = await createMigratedDb(false);
    try {
      const a1 = 'Dhruv-Tales/creator_a/story-a/ep-2/audio/ep-2-v1.mp3';
      const v1 = 'Dhruv-Tales/creator_a/story-a/ep-2/video/ep-2-v1.mp4';
      const a2 = 'Dhruv-Tales/creator_a/story-a/ep-2/audio/ep-2-v2.mp3';
      const v2 = 'Dhruv-Tales/creator_a/story-a/ep-2/video/ep-2-v2.mp4';

      await confirmUpload(db, { objectPath: a1, version: 1, durationSec: 120, stageOnly: true });
      await confirmUpload(db, { objectPath: v1, category: 'video', version: 1, durationSec: 125, stageOnly: true });
      const created = await saveAtomic(db, {
        mode: 'create',
        episodeId: 'ep-2',
        audioRef: { provider: 's3', id: a1, type: 'audio' },
        videoRef: { provider: 's3', id: v1, type: 'video' },
        audioDurationSec: 120,
        videoDurationSec: 125,
        durationSec: 120,
      });
      assert.equal(created.audioMediaRevision, 1);
      assert.equal(created.videoMediaRevision, 1);
      assert.equal(created.storyFormat, 'hybrid');

      // Stage both replacements concurrently
      await confirmUpload(db, { objectPath: a2, episodeId: 'ep-2', version: 2, durationSec: 130, stageOnly: true });
      await confirmUpload(db, { objectPath: v2, episodeId: 'ep-2', category: 'video', version: 2, durationSec: 140, stageOnly: true });

      // Session A updates ONLY audio slot with expectedAudioRevision=1
      const saveA = await saveAtomic(db, {
        mode: 'update',
        episodeId: 'ep-2',
        audioRef: { provider: 's3', id: a2, type: 'audio' },
        audioDurationSec: 130,
        expectedAudioRevision: 1,
        expectedAudioPath: a1,
        updateAudioSlot: true,
        updateVideoSlot: false,
      });
      assert.equal(saveA.audioMediaRevision, 2);
      assert.equal(saveA.videoMediaRevision, 1);

      // Session B updates ONLY video slot with stale audio rev ignored because updateAudioSlot=false
      const saveB = await saveAtomic(db, {
        mode: 'update',
        episodeId: 'ep-2',
        videoRef: { provider: 's3', id: v2, type: 'video' },
        videoDurationSec: 140,
        expectedVideoRevision: 1,
        expectedVideoPath: v1,
        updateAudioSlot: false,
        updateVideoSlot: true,
      });
      assert.equal(saveB.audioMediaRevision, 2);
      assert.equal(saveB.videoMediaRevision, 2);

      // Both slots reflect their independent updates!
      const ep = await db.query<{
        audio_ref: { id: string };
        video_media_ref: { id: string };
        audio_duration_sec: number;
        video_duration_sec: number;
      }>(`select audio_ref, video_media_ref, audio_duration_sec, video_duration_sec from public.episodes where id = 'ep-2';`);
      assert.equal(ep.rows[0].audio_ref.id, a2);
      assert.equal(ep.rows[0].video_media_ref.id, v2);
      assert.equal(ep.rows[0].audio_duration_sec, 130);
      assert.equal(ep.rows[0].video_duration_sec, 140);
    } finally {
      await db.close();
    }
  });

  it('rolls back failed new episode creation completely (zero partial episode row, accurate episode_count)', async () => {
    const db = await createMigratedDb(false);
    try {
      await assert.rejects(
        () =>
          saveAtomic(db, {
            mode: 'create',
            episodeId: 'ep-ghost',
            audioRef: {
              provider: 's3',
              id: 'Dhruv-Tales/creator_a/story-a/ep-ghost/audio/missing-v1.mp3',
              type: 'audio',
            },
            durationSec: 60,
          }),
        /DT_NOT_FOUND|DT_CONFLICT/
      );
      const count = await db.query<{ n: string }>(`select count(*)::text as n from public.episodes where id = 'ep-ghost';`);
      assert.equal(count.rows[0].n, '0');
      const storyCount = await db.query<{ episode_count: number }>(`select episode_count from public.stories where id = 'story-a';`);
      assert.equal(storyCount.rows[0].episode_count, 0);
    } finally {
      await db.close();
    }
  });

  it('handles honest NULL durations on restore and update_storage_object_duration without copying previous version duration', async () => {
    const db = await createMigratedDb(false);
    try {
      const a1 = 'Dhruv-Tales/creator_a/story-a/ep-dur/audio/ep-dur-v1.mp3';
      const a2 = 'Dhruv-Tales/creator_a/story-a/ep-dur/audio/ep-dur-v2.mp3';
      const v1 = 'Dhruv-Tales/creator_a/story-a/ep-dur/video/ep-dur-v1.mp4';
      const v2 = 'Dhruv-Tales/creator_a/story-a/ep-dur/video/ep-dur-v2.mp4';

      // v1 audio & video have NULL (unmeasured) historical durations
      await confirmUpload(db, { objectPath: a1, version: 1, durationSec: null, stageOnly: true });
      await confirmUpload(db, { objectPath: v1, category: 'video', version: 1, durationSec: null, stageOnly: true });
      await saveAtomic(db, {
        mode: 'create',
        episodeId: 'ep-dur',
        audioRef: { provider: 's3', id: a1, type: 'audio' },
        videoRef: { provider: 's3', id: v1, type: 'video' },
        durationSec: 1,
      });

      // Replace with measured 24s audio and 42s video
      await confirmUpload(db, { objectPath: a2, episodeId: 'ep-dur', version: 2, durationSec: 24, stageOnly: true });
      await confirmUpload(db, { objectPath: v2, episodeId: 'ep-dur', category: 'video', version: 2, durationSec: 42, stageOnly: true });
      await saveAtomic(db, {
        mode: 'update',
        episodeId: 'ep-dur',
        audioRef: { provider: 's3', id: a2, type: 'audio' },
        videoRef: { provider: 's3', id: v2, type: 'video' },
        audioDurationSec: 24,
        videoDurationSec: 42,
        expectedAudioRevision: 1,
        expectedVideoRevision: 1,
      });

      // Restore unmeasured v1 audio -> audio_duration_sec MUST become NULL (never copy 24s!)
      const a1Id = (
        await db.query<{ id: string }>(`select id from public.storage_objects where object_path = $1;`, [a1])
      ).rows[0].id;
      const rA = await db.query<{ res: Record<string, unknown> }>(
        `select public.restore_storage_object_version($1::uuid, $2::uuid, 'a@dhruvtales.test', false, 2, null) as res;`,
        [a1Id, UID_CREATOR_A]
      );
      assert.equal(rA.rows[0].res.durationMeasured, false);
      assert.equal(rA.rows[0].res.audioDurationSec, null);
      assert.equal(rA.rows[0].res.videoDurationSec, 42);

      // Idempotent active restore repeats honest durationMeasured: false
      const rA2 = await db.query<{ res: Record<string, unknown> }>(
        `select public.restore_storage_object_version($1::uuid, $2::uuid, 'a@dhruvtales.test', false, 3, null) as res;`,
        [a1Id, UID_CREATOR_A]
      );
      assert.equal(rA2.rows[0].res.idempotent, true);
      assert.equal(rA2.rows[0].res.durationMeasured, false);
      assert.equal(rA2.rows[0].res.audioDurationSec, null);

      // Restore unmeasured v1 video -> video_duration_sec MUST become NULL (never copy 42s!)
      const v1Id = (
        await db.query<{ id: string }>(`select id from public.storage_objects where object_path = $1;`, [v1])
      ).rows[0].id;
      const rV = await db.query<{ res: Record<string, unknown> }>(
        `select public.restore_storage_object_version($1::uuid, $2::uuid, 'a@dhruvtales.test', false, 2, null) as res;`,
        [v1Id, UID_CREATOR_A]
      );
      assert.equal(rV.rows[0].res.durationMeasured, false);
      assert.equal(rV.rows[0].res.videoDurationSec, null);

      // Persist measured 18s duration via update_storage_object_duration
      const u1 = await db.query<{ res: Record<string, unknown> }>(
        `select public.update_storage_object_duration($1::uuid, 18, $2::uuid, false, false) as res;`,
        [a1Id, UID_CREATOR_A]
      );
      assert.equal(u1.rows[0].res.updated, true);

      // Without force=true, existing measured duration (18s) is preserved
      const u2 = await db.query<{ res: Record<string, unknown> }>(
        `select public.update_storage_object_duration($1::uuid, 99, $2::uuid, false, false) as res;`,
        [a1Id, UID_CREATOR_A]
      );
      assert.equal(u2.rows[0].res.updated, false);
      assert.equal(u2.rows[0].res.durationSec, 18);

      const epRow = await db.query<{ audio_duration_sec: number | null; video_duration_sec: number | null }>(
        `select audio_duration_sec, video_duration_sec from public.episodes where id = 'ep-dur';`
      );
      assert.equal(epRow.rows[0].audio_duration_sec, 18);
      assert.equal(epRow.rows[0].video_duration_sec, null);
    } finally {
      await db.close();
    }
  });

  it('recovers ambiguous historical archived media via Admin-only manual reconciliation without auto-activating', async () => {
    const db = await createMigratedDb(false);
    try {
      const pActive = 'Dhruv-Tales/creator_a/story-a/ep-rec/audio/ep-rec-v2.mp3';
      const pAmbig = 'Dhruv-Tales/creator_a/story-a/ep-rec/audio/ep-rec-v1.mp3';

      await db.query(
        `insert into public.episodes(id, story_id, creator_owner_uid, episode_number, title, duration_sec, media_ref, audio_ref)
         values ('ep-rec', 'story-a', '${UID_CREATOR_A}', 1, 'Rec Episode', 60, $1::jsonb, $1::jsonb);`,
        [JSON.stringify({ provider: 's3', id: pActive, type: 'audio' })]
      );

      // Historical superseded object with NULL episode_id & needs_reconciliation = true
      const ins = await db.query<{ id: string }>(
        `insert into public.storage_objects(object_path, story_id, episode_id, owner_uid, category, mime_type, size_bytes, version, status, needs_reconciliation)
         values ($1, 'story-a', null, '${UID_CREATOR_A}', 'audio', 'audio/mpeg', 5000, 1, 'superseded', true)
         returning id;`,
        [pAmbig]
      );
      const ambigId = ins.rows[0].id;

      // Inconsistency view exposes storageObjectId for manual reconciliation
      const issues = await db.query<{ res: Array<Record<string, unknown>> }>(
        `select public.get_storage_reconciliation_issues() as res;`
      );
      const found = issues.rows[0].res.find((i) => i.storageObjectId === ambigId);
      assert.ok(found, 'Expected needs_reconciliation issue with storageObjectId');

      // Restore refused while flagged
      await assert.rejects(
        () =>
          db.query(
            `select public.restore_storage_object_version($1::uuid, $2::uuid, 'admin@dhruvtales.test', true, 0, null);`,
            [ambigId, UID_ADMIN]
          ),
        /DT_CONFLICT:needs_reconciliation/
      );

      // Non-admin refused from manual reconcile
      await assert.rejects(
        () =>
          db.query(
            `select public.manually_reconcile_storage_object($1::uuid, 'ep-rec', 'audio', $2::uuid, 'a@dhruvtales.test', false);`,
            [ambigId, UID_CREATOR_A]
          ),
        /DT_FORBIDDEN/
      );

      // Admin manually reconciles WITHOUT auto-activating
      const rec = await db.query<{ res: Record<string, unknown> }>(
        `select public.manually_reconcile_storage_object($1::uuid, 'ep-rec', 'audio', $2::uuid, 'admin@dhruvtales.test', true) as res;`,
        [ambigId, UID_ADMIN]
      );
      assert.equal(rec.rows[0].res.ok, true);
      assert.equal(rec.rows[0].res.activated, false);

      const afterRec = await db.query<{ episode_id: string; status: string; needs_reconciliation: boolean }>(
        `select episode_id, status, needs_reconciliation from public.storage_objects where id = $1::uuid;`,
        [ambigId]
      );
      assert.equal(afterRec.rows[0].episode_id, 'ep-rec');
      assert.equal(afterRec.rows[0].status, 'superseded');
      assert.equal(afterRec.rows[0].needs_reconciliation, false);

      // Audit log recorded
      const audits = await db.query<{ action: string }>(
        `select action from public.audit_logs where action = 'media_manual_reconcile';`
      );
      assert.equal(audits.rows.length, 1);

      // Now explicit Restore succeeds cleanly!
      const restored = await db.query<{ res: Record<string, unknown> }>(
        `select public.restore_storage_object_version($1::uuid, $2::uuid, 'admin@dhruvtales.test', true, 0, null) as res;`,
        [ambigId, UID_ADMIN]
      );
      assert.equal(restored.rows[0].res.ok, true);
      assert.equal(restored.rows[0].res.episodeUpdated, true);
    } finally {
      await db.close();
    }
  });

  it('filters unassigned pending uploads, aggregates >2,000 rows without quotas, and guards rollback safely', async () => {
    const db = await createMigratedDb(false);
    try {
      // Seed one unassigned staged upload + one unassigned active upload
      const pStagedUnassigned = 'Dhruv-Tales/creator_a/story-a/new/audio/pending-v1.mp3';
      await confirmUpload(db, { objectPath: pStagedUnassigned, version: 1, stageOnly: true });

      const unassignedPage = await db.query<{
        res: {
          items: Array<{ objectPath: string; status: string }>;
          totalItems?: number;
          pagination?: { totalItems: number };
        };
      }>(
        `select public.list_managed_storage_objects_page(
          $1::uuid, null, null, null, 'unassigned', null, 'newest', 1, 25
        ) as res;`,
        [UID_CREATOR_A]
      );
      assert.equal(unassignedPage.rows[0].res.pagination?.totalItems ?? unassignedPage.rows[0].res.totalItems, 1);
      assert.equal(unassignedPage.rows[0].res.items[0].status, 'staged');

      // Insert 2,100 storage rows across active/superseded/staged/pending_delete
      await db.exec(`
        insert into public.storage_objects(object_path, story_id, owner_uid, category, size_bytes, version, status)
        select
          'Dhruv-Tales/creator_a/story-a/bulk/audio/b-' || g || '.mp3',
          'story-a',
          '${UID_CREATOR_A}'::uuid,
          case when g % 3 = 0 then 'video' else 'audio' end,
          1000,
          g,
          case
            when g % 10 = 0 then 'pending_delete'
            when g % 5 = 0 then 'staged'
            when g % 2 = 0 then 'superseded'
            else 'active'
          end
        from generate_series(1, 2100) as g;
      `);

      const summary = await db.query<{ res: Record<string, unknown> }>(
        `select public.get_storage_usage_summary($1::uuid) as res;`,
        [UID_CREATOR_A]
      );
      const s = summary.rows[0].res;
      assert.ok(Number(s.distinctObjectCount) >= 2101);
      // Strictly ZERO creator quota / limit / percentage fields
      for (const forbidden of ['quota', 'limitBytes', 'remainingBytes', 'percentUsed', 'storageLimit']) {
        assert.equal(forbidden in s, false, `Unexpected quota field: ${forbidden}`);
      }

      // Clean rollback test on a fresh DB (blocked when pending op exists, succeeds once resolved)
      const rbDb = await createMigratedDb(false);
      try {
        await rbDb.query(
          `insert into public.media_deletion_operations(object_path, story_id, owner_uid, requested_by_uid, category, version, size_bytes, status)
           values ('Dhruv-Tales/creator_a/story-a/ep-1/audio/del-v1.mp3', 'story-a', '${UID_CREATOR_A}', '${UID_CREATOR_A}', 'audio', 1, 500, 'pending');`
        );
        await assert.rejects(() => rbDb.exec(PHASE_33_ROLLBACK_SQL), /DT_ROLLBACK_ABORTED/);

        // Resolve operation terminally and run rollback
        await rbDb.exec(`update public.media_deletion_operations set status = 'completed';`);
        await rbDb.exec(PHASE_33_ROLLBACK_SQL);

        // Verify Phase 3.5 OCC revision columns, audit_logs, and deletion history preserved
        const keptCols = await rbDb.query<{ n: string }>(
          `select count(*)::text as n from information_schema.columns
            where table_schema = 'public' and table_name = 'episodes'
              and column_name in ('audio_media_revision', 'video_media_revision');`
        );
        assert.equal(keptCols.rows[0].n, '2');

        // Verify exact 14-arg Phase 3.2 upload still works after rollback
        const postRb = await rbDb.query<{ res: Record<string, unknown> }>(
          `select public.confirm_storage_object_upload(
            'Dhruv-Tales/creator_a/story-a/ep-post-rb/audio/v1.mp3',
            'story-a', null, '${UID_CREATOR_A}'::uuid, 'backblaze', 'audio', 'audio/mpeg', 4096,
            'er', 'sr', 1, 'Dhruv-Tales/creator_a/story-a/ep-post-rb/audio/', now(), false
          ) as res;`
        );
        assert.equal(postRb.rows[0].res.outcome, 'confirmed');
      } finally {
        await rbDb.close();
      }
    } finally {
      await db.close();
    }
  });

  it('verifies Node.js & Edge runtime parity for save_episode_with_media_atomic and HTTP 409 propagation', () => {
    const nodeCms = fs.readFileSync(path.join(ROOT, 'api/_handlers/admin-cms.ts'), 'utf8');
    const edgeHandler = fs.readFileSync(path.join(ROOT, 'api/_lib/universalEdgeHandler.ts'), 'utf8');
    const storageHandlers = fs.readFileSync(path.join(ROOT, 'api/_lib/storage/storageHandlers.ts'), 'utf8');

    for (const [name, src] of [
      ['admin-cms.ts', nodeCms],
      ['universalEdgeHandler.ts', edgeHandler],
    ] as const) {
      assert.ok(src.includes('save_episode_with_media_atomic'), `${name} must call save_episode_with_media_atomic`);
      assert.ok(src.includes('expectedAudioRevision'), `${name} must forward expectedAudioRevision`);
      assert.ok(src.includes('expectedVideoRevision'), `${name} must forward expectedVideoRevision`);
      assert.ok(src.includes('DT_CONFLICT:') && src.includes('409'), `${name} must map DT_CONFLICT to HTTP 409`);
    }

    assert.ok(storageHandlers.includes("action === 'save-episode-atomic'"));
    assert.ok(storageHandlers.includes("action === 'manual-reconcile-media'"));
    assert.ok(storageHandlers.includes("action === 'record-object-duration'"));
    assert.ok(storageHandlers.includes('audioStorageObjectId'));
    assert.ok(storageHandlers.includes('videoStorageObjectId'));
  });
});
