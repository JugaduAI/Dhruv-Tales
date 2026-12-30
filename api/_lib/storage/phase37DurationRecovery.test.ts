import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { handleStorageApiRequest } from './storageHandlers.js';

const ROOT = process.cwd();
const PHASE_32_SQL = fs.readFileSync(
  path.join(ROOT, 'supabase/migrations/20261229143700_phase3_2_atomic_media_confirmation.sql'),
  'utf8'
);
const PHASE_33_SQL = fs.readFileSync(
  path.join(ROOT, 'supabase/migrations/20261229160500_phase3_3_media_manager_restore_delete.sql'),
  'utf8'
);
const PHASE_37_SQL = fs.readFileSync(
  path.join(ROOT, 'supabase/migrations/20261230060000_phase3_7_media_duration_recovery.sql'),
  'utf8'
);
const PHASE_37_ROLLBACK_SQL = fs.readFileSync(
  path.join(ROOT, 'supabase/rollback/20261230060000_phase3_7_media_duration_recovery_rollback.sql'),
  'utf8'
);

const UID_CREATOR_A = '11111111-1111-4111-8111-111111111111';
const UID_CREATOR_B = '22222222-2222-4222-8222-222222222222';
const UID_ADMIN = '33333333-3333-4333-8333-333333333333';
const UID_BANNED = '55555555-5555-4555-8555-555555555555';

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
    ('${UID_BANNED}');

  insert into public.profiles(id, email, display_name, user_code, role, banned) values
    ('${UID_CREATOR_A}', 'a@dhruvtales.test', 'Creator A', 'CR-001', 'creator', false),
    ('${UID_CREATOR_B}', 'b@dhruvtales.test', 'Creator B', 'CR-002', 'creator', false),
    ('${UID_ADMIN}', 'admin@dhruvtales.test', 'Chief Admin', 'AD-001', 'admin', false),
    ('${UID_BANNED}', 'banned@dhruvtales.test', 'Banned', 'CR-009', 'creator', true);

  insert into public.stories(id, title, title_hi, creator_owner_uid) values
    ('story-a', 'Story A', 'कहानी A', '${UID_CREATOR_A}'),
    ('story-b', 'Story B', 'कहानी B', '${UID_CREATOR_B}');
`;

async function createPhase37Db(applyTwice = false): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(BOOTSTRAP_SQL);
  await db.exec(PHASE_32_SQL);
  await db.exec(PHASE_33_SQL);
  await db.exec(PHASE_37_SQL);
  if (applyTwice) {
    await db.exec(PHASE_37_SQL);
  }
  return db;
}

describe('Phase 3.7 — PostgreSQL Duration Recovery & Metadata Health (PGlite)', () => {
  it('applies Phase 3.7 cleanly and idempotently with zero overload ambiguity', async () => {
    const db = await createPhase37Db(true);
    try {
      const fnCheck = await db.query<{ proname: string; nargs: number }>(`
        select p.proname, p.pronargs::integer as nargs
        from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public'
          and p.proname in (
            'get_media_metadata_health_summary',
            'is_storage_object_duration_eligible',
            'list_media_missing_duration_page',
            'repair_storage_object_duration',
            'restore_storage_object_version',
            'update_storage_object_duration'
          )
        order by p.proname, p.pronargs;
      `);
      assert.deepEqual(fnCheck.rows, [
        { proname: 'get_media_metadata_health_summary', nargs: 0 },
        { proname: 'is_storage_object_duration_eligible', nargs: 3 },
        { proname: 'list_media_missing_duration_page', nargs: 4 },
        { proname: 'repair_storage_object_duration', nargs: 13 },
        { proname: 'restore_storage_object_version', nargs: 6 },
        { proname: 'update_storage_object_duration', nargs: 5 },
      ]);
    } finally {
      await db.close();
    }
  });

  it('computes accurate health summary & paginated missing list excluding covers/trailers/demos/thumbnails/deleted', async () => {
    const db = await createPhase37Db();
    try {
      await db.exec(`
        insert into public.episodes(id, story_id, creator_owner_uid, episode_number, title, duration_sec, audio_duration_sec, video_duration_sec, media_ref, audio_ref, video_media_ref)
        values
          ('ep-1', 'story-a', '${UID_CREATOR_A}', 1, 'Episode 1', 24, 24, 38,
           '{"provider":"s3","id":"Dhruv-Tales/u/story-a/ep-1/audio/v2.mp3","type":"audio"}'::jsonb,
           '{"provider":"s3","id":"Dhruv-Tales/u/story-a/ep-1/audio/v2.mp3","type":"audio"}'::jsonb,
           '{"provider":"s3","id":"Dhruv-Tales/u/story-a/ep-1/video/v1.mp4","type":"video"}'::jsonb);

        insert into public.storage_objects(object_path, story_id, episode_id, owner_uid, category, version, status, size_bytes, duration_sec)
        values
          ('Dhruv-Tales/u/story-a/ep-1/audio/v1.mp3', 'story-a', 'ep-1', '${UID_CREATOR_A}', 'audio', 1, 'superseded', 1000, null),
          ('Dhruv-Tales/u/story-a/ep-1/audio/v2.mp3', 'story-a', 'ep-1', '${UID_CREATOR_A}', 'audio', 2, 'active', 2000, 24),
          ('Dhruv-Tales/u/story-a/ep-1/audio/v3.mp3', 'story-a', 'ep-1', '${UID_CREATOR_A}', 'audio', 3, 'staged', 3000, 0),
          ('Dhruv-Tales/u/story-a/ep-1/video/v1.mp4', 'story-a', 'ep-1', '${UID_CREATOR_A}', 'video', 1, 'active', 4000, null),
          ('Dhruv-Tales/u/story-a/cover/v1.webp', 'story-a', null, '${UID_CREATOR_A}', 'thumbnail', 1, 'active', 500, null),
          ('Dhruv-Tales/u/story-a/trailer/v1.mp4', 'story-a', null, '${UID_CREATOR_A}', 'video', 1, 'active', 600, null),
          ('Dhruv-Tales/u/story-a/ep-1_trailer/v1.mp4', 'story-a', null, '${UID_CREATOR_A}', 'video', 1, 'active', 610, null),
          ('Dhruv-Tales/u/story-a/covers/v1.webp', 'story-a', null, '${UID_CREATOR_A}', 'thumbnail', 1, 'active', 510, null),
          ('Dhruv-Tales/u/story-a/demo/v1.mp3', 'story-a', null, '${UID_CREATOR_A}', 'audio', 1, 'active', 700, null),
          ('Dhruv-Tales/u/story-a/demos/v1.mp3', 'story-a', null, '${UID_CREATOR_A}', 'audio', 1, 'active', 710, null),
          ('Dhruv-Tales/u/story-a/ep-1/audio/v9.mp3', 'story-a', 'ep-1', '${UID_CREATOR_A}', 'audio', 9, 'delete_failed', 720, null),
          ('Dhruv-Tales/u/story-a/ep-1/audio/v8.mp3', 'story-a', 'ep-1', '${UID_CREATOR_A}', 'audio', 8, 'migrated', 730, null),
          ('Dhruv-Tales/u/story-a/ep-1/video/mismatch.mp4', 'story-a', 'ep-1', '${UID_CREATOR_A}', 'audio', 1, 'active', 740, null),
          ('Dhruv-Tales/u/story-a/ep-1/audio/v0.mp3', 'story-a', 'ep-1', '${UID_CREATOR_A}', 'audio', 1, 'deleted', 800, null);
      `);

      const summaryRes = await db.query<{ res: Record<string, number> }>(
        `select public.get_media_metadata_health_summary() as res;`
      );
      assert.deepEqual(summaryRes.rows[0].res, {
        totalEligible: 4,
        verifiedCount: 1,
        missingOrInvalidCount: 3,
        activeNeedsRepair: 1,
        archivedNeedsRepair: 1,
        stagedNeedsRepair: 1,
        audioNeedsRepair: 2,
        videoNeedsRepair: 1,
      });

      const page1 = await db.query<{ res: { items: Array<{ objectPath: string; audioMediaRevision: number | null; videoMediaRevision: number | null }>; pagination: { totalItems: number; totalPages: number } } }>(
        `select public.list_media_missing_duration_page('all', 'all', 1, 2) as res;`
      );
      assert.equal(page1.rows[0].res.pagination.totalItems, 3);
      assert.equal(page1.rows[0].res.pagination.totalPages, 2);
      assert.equal(page1.rows[0].res.items.length, 2);
      assert.equal(page1.rows[0].res.items[0].objectPath, 'Dhruv-Tales/u/story-a/ep-1/video/v1.mp4');
      assert.equal(typeof page1.rows[0].res.items[0].audioMediaRevision, 'number');
      assert.equal(typeof page1.rows[0].res.items[0].videoMediaRevision, 'number');

      const archivedOnly = await db.query<{ res: { items: Array<{ objectPath: string }> } }>(
        `select public.list_media_missing_duration_page('superseded', 'audio', 1, 10) as res;`
      );
      assert.deepEqual(
        archivedOnly.rows[0].res.items.map((i) => i.objectPath),
        ['Dhruv-Tales/u/story-a/ep-1/audio/v1.mp3']
      );
    } finally {
      await db.close();
    }
  });

  it('repairs NULL/0/archived/active/video-only safely, blocks stale OCC, preserves valid durations, isolates slots & logs audit once', async () => {
    const db = await createPhase37Db();
    try {
      await db.exec(`
        insert into public.episodes(id, story_id, creator_owner_uid, episode_number, title, duration_sec, audio_duration_sec, video_duration_sec, audio_media_revision, video_media_revision, media_ref, audio_ref, video_media_ref)
        values
          ('ep-h', 'story-a', '${UID_CREATOR_A}', 1, 'Hybrid Ep', 18, 18, null, 3, 2,
           '{"provider":"s3","id":"Dhruv-Tales/u/story-a/ep-h/audio/v2.mp3","type":"audio"}'::jsonb,
           '{"provider":"s3","id":"Dhruv-Tales/u/story-a/ep-h/audio/v2.mp3","type":"audio"}'::jsonb,
           '{"provider":"s3","id":"Dhruv-Tales/u/story-a/ep-h/video/v1.mp4","type":"video"}'::jsonb),
          ('ep-v', 'story-a', '${UID_CREATOR_A}', 2, 'Video Only Ep', 10, null, null, 1, 1,
           '{"provider":"s3","id":"Dhruv-Tales/u/story-a/ep-v/video/v1.mp4","type":"video"}'::jsonb,
           '{"provider":"s3","id":"Dhruv-Tales/u/story-a/ep-v/video/v1.mp4","type":"video"}'::jsonb,
           null);
      `);

      const ids = await db.query<{ key: string; id: string }>(`
        insert into public.storage_objects(object_path, story_id, episode_id, owner_uid, category, version, status, size_bytes, duration_sec)
        values
          ('Dhruv-Tales/u/story-a/ep-h/audio/v1.mp3', 'story-a', 'ep-h', '${UID_CREATOR_A}', 'audio', 1, 'superseded', 100, null),
          ('Dhruv-Tales/u/story-a/ep-h/audio/v2.mp3', 'story-a', 'ep-h', '${UID_CREATOR_A}', 'audio', 2, 'active', 200, 18),
          ('Dhruv-Tales/u/story-a/ep-h/video/v1.mp4', 'story-a', 'ep-h', '${UID_CREATOR_A}', 'video', 1, 'active', 300, 0),
          ('Dhruv-Tales/u/story-a/ep-v/video/v1.mp4', 'story-a', 'ep-v', '${UID_CREATOR_A}', 'video', 1, 'active', 400, null),
          ('Dhruv-Tales/u/story-a/cover/v1.webp', 'story-a', null, '${UID_CREATOR_A}', 'thumbnail', 1, 'active', 50, null)
        returning object_path as key, id::text;
      `);
      const byPath = new Map(ids.rows.map((r) => [r.key, r.id]));
      const archivedAudioId = byPath.get('Dhruv-Tales/u/story-a/ep-h/audio/v1.mp3')!;
      const activeAudioId = byPath.get('Dhruv-Tales/u/story-a/ep-h/audio/v2.mp3')!;
      const activeVideoId = byPath.get('Dhruv-Tales/u/story-a/ep-h/video/v1.mp4')!;
      const videoOnlyId = byPath.get('Dhruv-Tales/u/story-a/ep-v/video/v1.mp4')!;
      const thumbId = byPath.get('Dhruv-Tales/u/story-a/cover/v1.webp')!;

      // 1. Archived repair updates storage_objects ONLY; never touches episode or activates file
      const archRes = await db.query<{ res: Record<string, unknown> }>(
        `select public.repair_storage_object_duration($1::uuid, 24, $2::uuid, 'admin@dhruvtales.test', true, false, 'ep-h', 'Dhruv-Tales/u/story-a/ep-h/audio/v1.mp3') as res;`,
        [archivedAudioId, UID_ADMIN]
      );
      assert.equal(archRes.rows[0].res.updated, true);
      assert.equal(archRes.rows[0].res.episodeUpdated, false);
      assert.equal(archRes.rows[0].res.status, 'superseded');
      const epAfterArch = await db.query<{ duration_sec: number; audio_duration_sec: number; audio_media_revision: number }>(
        `select duration_sec, audio_duration_sec, audio_media_revision from public.episodes where id = 'ep-h';`
      );
      assert.equal(epAfterArch.rows[0].duration_sec, 18);
      assert.equal(epAfterArch.rows[0].audio_duration_sec, 18);
      assert.equal(epAfterArch.rows[0].audio_media_revision, 3);

      // 2. Existing valid duration preserved without force=true (no extra audit log)
      const skipRes = await db.query<{ res: Record<string, unknown> }>(
        `select public.update_storage_object_duration($1::uuid, 99, $2::uuid, true, false) as res;`,
        [activeAudioId, UID_ADMIN]
      );
      assert.equal(skipRes.rows[0].res.updated, false);
      assert.equal(skipRes.rows[0].res.durationSec, 18);

      // 3. Active video with stored 0 is treated as invalid and repaired WITHOUT force=true,
      //    leaving audio_duration_sec and BOTH media revisions untouched.
      const vidRes = await db.query<{ res: Record<string, unknown> }>(
        `select public.repair_storage_object_duration($1::uuid, 38, $2::uuid, 'admin@dhruvtales.test', true, false, 'ep-h', 'Dhruv-Tales/u/story-a/ep-h/video/v1.mp4') as res;`,
        [activeVideoId, UID_ADMIN]
      );
      assert.equal(vidRes.rows[0].res.updated, true);
      assert.equal(vidRes.rows[0].res.episodeUpdated, true);
      const epAfterVid = await db.query<{ duration_sec: number; audio_duration_sec: number; video_duration_sec: number; audio_media_revision: number; video_media_revision: number }>(
        `select duration_sec, audio_duration_sec, video_duration_sec, audio_media_revision, video_media_revision from public.episodes where id = 'ep-h';`
      );
      assert.equal(epAfterVid.rows[0].duration_sec, 18);
      assert.equal(epAfterVid.rows[0].audio_duration_sec, 18);
      assert.equal(epAfterVid.rows[0].video_duration_sec, 38);
      assert.equal(epAfterVid.rows[0].audio_media_revision, 3);
      assert.equal(epAfterVid.rows[0].video_media_revision, 2);

      // 4. Video-only episode stored inside audio_ref updates video_duration_sec and duration_sec
      const vOnlyRes = await db.query<{ res: Record<string, unknown> }>(
        `select public.repair_storage_object_duration($1::uuid, 52, $2::uuid, 'a@dhruvtales.test', false, false, 'ep-v', null) as res;`,
        [videoOnlyId, UID_CREATOR_A]
      );
      assert.equal(vOnlyRes.rows[0].res.episodeUpdated, true);
      const epV = await db.query<{ duration_sec: number; video_duration_sec: number }>(
        `select duration_sec, video_duration_sec from public.episodes where id = 'ep-v';`
      );
      assert.equal(epV.rows[0].duration_sec, 52);
      assert.equal(epV.rows[0].video_duration_sec, 52);

      // 5. Reject stale OCC path, cross-creator, banned user, and thumbnail
      await assert.rejects(
        () => db.query(`select public.repair_storage_object_duration($1::uuid, 45, $2::uuid, '', true, true, 'ep-h', 'Dhruv-Tales/wrong/path.mp4');`, [activeVideoId, UID_ADMIN]),
        /DT_CONFLICT:stale_media_metadata/
      );
      await assert.rejects(
        () => db.query(`select public.repair_storage_object_duration($1::uuid, 45, $2::uuid, '', false, false, 'ep-h', null);`, [activeVideoId, UID_CREATOR_B]),
        /DT_FORBIDDEN:not_owner/
      );
      await assert.rejects(
        () => db.query(`select public.repair_storage_object_duration($1::uuid, 45, $2::uuid, '', false, false, null, null);`, [activeVideoId, UID_BANNED]),
        /DT_FORBIDDEN:account_suspended/
      );
      await assert.rejects(
        () => db.query(`select public.repair_storage_object_duration($1::uuid, 45, $2::uuid, '', true, false, null, null);`, [thumbId, UID_ADMIN]),
        /DT_INVALID:ineligible_media/
      );

      // 6. Audit logs written ONLY for actual changes (3 repairs: archived audio, hybrid video, video-only)
      const audits = await db.query<{ action: string; details: Record<string, unknown> }>(
        `select action, details from public.audit_logs where action = 'media_duration_repaired';`
      );
      assert.equal(audits.rows.length, 3);
      for (const a of audits.rows) {
        const serialized = JSON.stringify(a.details);
        assert.equal(/https?:\/\/|signature=|token=/i.test(serialized), false);
      }

      // 7. Non-destructive rollback drops Phase 3.7 RPCs & preserves recovered durations and audits
      await db.exec(PHASE_37_ROLLBACK_SQL);
      const afterRollbackObj = await db.query<{ duration_sec: number }>(
        `select duration_sec from public.storage_objects where id = $1::uuid;`,
        [archivedAudioId]
      );
      assert.equal(afterRollbackObj.rows[0].duration_sec, 24);
      const afterRollbackAudits = await db.query<{ cnt: string }>(
        `select count(*)::text as cnt from public.audit_logs where action = 'media_duration_repaired';`
      );
      assert.equal(afterRollbackAudits.rows[0].cnt, '3');
      const remaining = await db.query<{ proname: string }>(`
        select p.proname from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = 'repair_storage_object_duration';
      `);
      assert.equal(remaining.rows.length, 0);

      // 8. Reapplying Phase 3.7 after rollback succeeds cleanly without losing state
      await db.exec(PHASE_37_SQL);
      const afterReapply = await db.query<{ duration_sec: number }>(
        `select duration_sec from public.storage_objects where id = $1::uuid;`,
        [archivedAudioId]
      );
      assert.equal(afterReapply.rows[0].duration_sec, 24);
    } finally {
      await db.close();
    }
  });

  it('fixes reproduced 24s -> NULL archived restore bug with explicit unknown state, reload integrity, repair to 18s & hybrid isolation', async () => {
    const db = await createPhase37Db();
    try {
      await db.exec(`
        insert into public.episodes(
          id, story_id, creator_owner_uid, episode_number, title,
          duration_sec, audio_duration_sec, video_duration_sec,
          audio_duration_state, video_duration_state,
          audio_media_revision, video_media_revision,
          media_ref, audio_ref, video_media_ref
        )
        values (
          'ep-bug', 'story-a', '${UID_CREATOR_A}', 1, 'Bug Repro Ep',
          24, 24, 38,
          'verified', 'verified',
          2, 1,
          '{"provider":"s3","id":"Dhruv-Tales/u/story-a/ep-bug/audio/v2.mp3","type":"audio"}'::jsonb,
          '{"provider":"s3","id":"Dhruv-Tales/u/story-a/ep-bug/audio/v2.mp3","type":"audio"}'::jsonb,
          '{"provider":"s3","id":"Dhruv-Tales/u/story-a/ep-bug/video/v1.mp4","type":"video"}'::jsonb
        );
      `);

      const inserted = await db.query<{ path: string; id: string }>(`
        insert into public.storage_objects(object_path, story_id, episode_id, owner_uid, category, version, status, size_bytes, duration_sec)
        values
          ('Dhruv-Tales/u/story-a/ep-bug/audio/v1.mp3', 'story-a', 'ep-bug', '${UID_CREATOR_A}', 'audio', 1, 'superseded', 1000, null),
          ('Dhruv-Tales/u/story-a/ep-bug/audio/v2.mp3', 'story-a', 'ep-bug', '${UID_CREATOR_A}', 'audio', 2, 'active', 2000, 24),
          ('Dhruv-Tales/u/story-a/ep-bug/video/v0.mp4', 'story-a', 'ep-bug', '${UID_CREATOR_A}', 'video', 0, 'superseded', 3000, null),
          ('Dhruv-Tales/u/story-a/ep-bug/video/v1.mp4', 'story-a', 'ep-bug', '${UID_CREATOR_A}', 'video', 1, 'active', 4000, 38)
        returning object_path as path, id::text;
      `);
      const ids = new Map(inserted.rows.map((r) => [r.path, r.id]));
      const audioV1 = ids.get('Dhruv-Tales/u/story-a/ep-bug/audio/v1.mp3')!;
      const videoV0 = ids.get('Dhruv-Tales/u/story-a/ep-bug/video/v0.mp4')!;

      // Step 1: Restore archived audio v1 (NULL duration) over verified 24s audio v2
      const restoreRes = await db.query<{ res: Record<string, unknown> }>(
        `select public.restore_storage_object_version($1::uuid, $2::uuid, 'admin@dhruvtales.test', true, 2, 'Dhruv-Tales/u/story-a/ep-bug/audio/v2.mp3') as res;`,
        [audioV1, UID_ADMIN]
      );
      assert.equal(restoreRes.rows[0].res.ok, true);
      assert.equal(restoreRes.rows[0].res.durationMeasured, false);
      assert.equal(restoreRes.rows[0].res.audioDurationSec, null);
      assert.equal(restoreRes.rows[0].res.audioDurationState, 'unknown');
      assert.equal(restoreRes.rows[0].res.videoDurationSec, 38);
      assert.equal(restoreRes.rows[0].res.videoDurationState, 'verified');

      // Step 2: Simulate full DB reload — audio_duration_state MUST remain 'unknown' even though duration_sec stays >=1 (24)
      const reloaded = await db.query<{
        duration_sec: number;
        audio_duration_sec: number | null;
        audio_duration_state: string;
        video_duration_sec: number | null;
        video_duration_state: string;
        audio_media_revision: number;
      }>(`
        select duration_sec, audio_duration_sec, audio_duration_state,
               video_duration_sec, video_duration_state, audio_media_revision
        from public.episodes where id = 'ep-bug';
      `);
      assert.equal(reloaded.rows[0].duration_sec, 24);
      assert.equal(reloaded.rows[0].audio_duration_sec, null);
      assert.equal(reloaded.rows[0].audio_duration_state, 'unknown');
      assert.equal(reloaded.rows[0].video_duration_sec, 38);
      assert.equal(reloaded.rows[0].video_duration_state, 'verified');
      assert.equal(reloaded.rows[0].audio_media_revision, 3);

      // Step 3: Repair active audio v1 to 18s — must update state to 'verified' and duration_sec to 18 without bumping revision
      const repairRes = await db.query<{ res: Record<string, unknown> }>(
        `select public.repair_storage_object_duration(
           $1::uuid, 18, $2::uuid, 'admin@dhruvtales.test', true, false,
           'ep-bug', 'Dhruv-Tales/u/story-a/ep-bug/audio/v1.mp3',
           true, 'active', 'audio', 'story-a', 3
         ) as res;`,
        [audioV1, UID_ADMIN]
      );
      assert.equal(repairRes.rows[0].res.updated, true);
      assert.equal(repairRes.rows[0].res.episodeUpdated, true);

      const afterRepair = await db.query<{
        duration_sec: number;
        audio_duration_sec: number | null;
        audio_duration_state: string;
        audio_media_revision: number;
      }>(`
        select duration_sec, audio_duration_sec, audio_duration_state, audio_media_revision
        from public.episodes where id = 'ep-bug';
      `);
      assert.equal(afterRepair.rows[0].duration_sec, 18);
      assert.equal(afterRepair.rows[0].audio_duration_sec, 18);
      assert.equal(afterRepair.rows[0].audio_duration_state, 'verified');
      assert.equal(afterRepair.rows[0].audio_media_revision, 3);

      // Step 4: Restoring unmeasured video v0 on hybrid episode keeps audio duration 18s / verified and sets video unknown
      const vRestore = await db.query<{ res: Record<string, unknown> }>(
        `select public.restore_storage_object_version($1::uuid, $2::uuid, 'admin@dhruvtales.test', true, 1, 'Dhruv-Tales/u/story-a/ep-bug/video/v1.mp4') as res;`,
        [videoV0, UID_ADMIN]
      );
      assert.equal(vRestore.rows[0].res.videoDurationState, 'unknown');
      assert.equal(vRestore.rows[0].res.audioDurationState, 'verified');
      assert.equal(vRestore.rows[0].res.audioDurationSec, 18);
      const afterVRestore = await db.query<{
        duration_sec: number;
        audio_duration_sec: number | null;
        audio_duration_state: string;
        video_duration_sec: number | null;
        video_duration_state: string;
      }>(`
        select duration_sec, audio_duration_sec, audio_duration_state, video_duration_sec, video_duration_state
        from public.episodes where id = 'ep-bug';
      `);
      assert.equal(afterVRestore.rows[0].duration_sec, 18);
      assert.equal(afterVRestore.rows[0].audio_duration_sec, 18);
      assert.equal(afterVRestore.rows[0].audio_duration_state, 'verified');
      assert.equal(afterVRestore.rows[0].video_duration_sec, null);
      assert.equal(afterVRestore.rows[0].video_duration_state, 'unknown');
    } finally {
      await db.close();
    }
  });

  it('enforces full OCC preconditions, missing-profile rejection, creator force restriction, and Phase 3.6 trigger sync', async () => {
    const db = await createPhase37Db();
    try {
      await db.exec(`
        insert into public.episodes(id, story_id, creator_owner_uid, episode_number, title, duration_sec, audio_duration_sec, audio_media_revision, media_ref, audio_ref)
        values (
          'ep-occ', 'story-a', '${UID_CREATOR_A}', 1, 'OCC Ep', 22, 22, 4,
          '{"provider":"s3","id":"Dhruv-Tales/u/story-a/ep-occ/audio/v2.mp3","type":"audio"}'::jsonb,
          '{"provider":"s3","id":"Dhruv-Tales/u/story-a/ep-occ/audio/v2.mp3","type":"audio"}'::jsonb
        );
      `);
      const ins = await db.query<{ path: string; id: string }>(`
        insert into public.storage_objects(object_path, story_id, episode_id, owner_uid, category, version, status, size_bytes, duration_sec)
        values
          ('Dhruv-Tales/u/story-a/ep-occ/audio/v1.mp3', 'story-a', 'ep-occ', '${UID_CREATOR_A}', 'audio', 1, 'superseded', 500, null),
          ('Dhruv-Tales/u/story-a/ep-occ/audio/v2.mp3', 'story-a', 'ep-occ', '${UID_CREATOR_A}', 'audio', 2, 'active', 500, 22)
        returning object_path as path, id::text;
      `);
      const byPath = new Map(ins.rows.map((r) => [r.path, r.id]));
      const v1 = byPath.get('Dhruv-Tales/u/story-a/ep-occ/audio/v1.mp3')!;
      const v2 = byPath.get('Dhruv-Tales/u/story-a/ep-occ/audio/v2.mp3')!;
      const missingActor = '99999999-9999-4999-8999-999999999999';

      // Missing actor profile rejected
      await assert.rejects(
        () => db.query(`select public.repair_storage_object_duration($1::uuid, 15, $2::uuid, '', true, false);`, [v1, missingActor]),
        /DT_FORBIDDEN:profile_missing/
      );
      // Creator force=true rejected
      await assert.rejects(
        () => db.query(`select public.repair_storage_object_duration($1::uuid, 15, $2::uuid, 'a@dhruvtales.test', false, true);`, [v2, UID_CREATOR_A]),
        /DT_FORBIDDEN:force_admin_only/
      );
      // Status mismatch rejected
      await assert.rejects(
        () => db.query(`select public.repair_storage_object_duration($1::uuid, 15, $2::uuid, '', true, false, 'ep-occ', null, true, 'active', 'audio', 'story-a', 4);`, [v1, UID_ADMIN]),
        /DT_CONFLICT:stale_media_metadata/
      );
      // Category mismatch rejected
      await assert.rejects(
        () => db.query(`select public.repair_storage_object_duration($1::uuid, 15, $2::uuid, '', true, false, 'ep-occ', null, true, 'superseded', 'video', 'story-a', null);`, [v1, UID_ADMIN]),
        /DT_CONFLICT:stale_media_metadata/
      );
      // Story mismatch rejected
      await assert.rejects(
        () => db.query(`select public.repair_storage_object_duration($1::uuid, 15, $2::uuid, '', true, false, 'ep-occ', null, true, 'superseded', 'audio', 'story-b', null);`, [v1, UID_ADMIN]),
        /DT_CONFLICT:stale_media_metadata/
      );
      // Explicit NULL episodeId mismatch rejected (expected unassigned, actually assigned)
      await assert.rejects(
        () => db.query(`select public.repair_storage_object_duration($1::uuid, 15, $2::uuid, '', true, false, null, null, true, 'superseded', 'audio', 'story-a', null);`, [v1, UID_ADMIN]),
        /DT_CONFLICT:stale_media_metadata/
      );
      // Slot revision mismatch rejected
      await assert.rejects(
        () => db.query(`select public.repair_storage_object_duration($1::uuid, 15, $2::uuid, '', true, true, 'ep-occ', null, true, 'active', 'audio', 'story-a', 99);`, [v2, UID_ADMIN]),
        /DT_CONFLICT:stale_media_metadata/
      );

      // Trigger keeps Phase 3.6 direct UPDATE writes accurate
      await db.exec(`
        update public.episodes
        set audio_ref = '{"provider":"s3","id":"Dhruv-Tales/u/story-a/ep-occ/audio/v3.mp3","type":"audio"}'::jsonb,
            audio_duration_sec = null
        where id = 'ep-occ';
      `);
      const afterSwapNull = await db.query<{ audio_duration_state: string }>(
        `select audio_duration_state from public.episodes where id = 'ep-occ';`
      );
      assert.equal(afterSwapNull.rows[0].audio_duration_state, 'unknown');

      await db.exec(`update public.episodes set audio_duration_sec = 33 where id = 'ep-occ';`);
      const afterPositive = await db.query<{ audio_duration_state: string }>(
        `select audio_duration_state from public.episodes where id = 'ep-occ';`
      );
      assert.equal(afterPositive.rows[0].audio_duration_state, 'verified');
    } finally {
      await db.close();
    }
  });
});

describe('Phase 3.7 — Handler Guards, Privacy & Runtime Parity', () => {
  it('enforces method/config guards on metadata-health and strict validation on record-object-duration', async () => {
    const methodUrl = new URL('https://app.example.com/api/storage/metadata-health');
    const methodRes = await handleStorageApiRequest(
      'metadata-health',
      new Request(methodUrl.toString(), { method: 'POST' }),
      methodUrl,
      {},
      {}
    );
    assert.equal(methodRes.status, 405);

    const noSupaRes = await handleStorageApiRequest(
      'metadata-health',
      new Request(methodUrl.toString(), { method: 'GET' }),
      methodUrl,
      {},
      {}
    );
    assert.equal(noSupaRes.status, 503);

    const durUrl = new URL('https://app.example.com/api/storage/record-object-duration');
    const durMethodRes = await handleStorageApiRequest(
      'record-object-duration',
      new Request(durUrl.toString(), { method: 'GET' }),
      durUrl,
      {},
      {}
    );
    assert.equal(durMethodRes.status, 405);

    // Strict validation tests with mocked Supabase auth (creator & admin)
    const mockCreatorUid = '11111111-1111-4111-8111-111111111111';
    const validObjId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/auth/v1/user')) {
        return new Response(JSON.stringify({ id: mockCreatorUid, email: 'c@dhruvtales.test' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/rest/v1/profiles')) {
        return new Response(
          JSON.stringify([{ id: mockCreatorUid, role: 'creator', email: 'c@dhruvtales.test', banned: false, is_disabled: false }]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    try {
      const testEnv = {
        SUPABASE_URL: 'https://mock.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'mock-service-key',
      };
      const postDur = (body: Record<string, unknown>) =>
        handleStorageApiRequest(
          'record-object-duration',
          new Request(durUrl.toString(), {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: 'Bearer mock-jwt',
            },
            body: JSON.stringify(body),
          }),
          durUrl,
          testEnv,
          {}
        );

      // Invalid durationSec types/values rejected
      for (const bad of ['18', true, null, 0, -5, 86401]) {
        const res = await postDur({ storageObjectId: validObjId, durationSec: bad });
        assert.equal(res.status, 400, `Expected 400 for durationSec=${JSON.stringify(bad)}`);
      }
      // Invalid force types rejected ("false" string MUST fail!)
      for (const badForce of ['false', 'true', 1, 0, null, {}]) {
        const res = await postDur({ storageObjectId: validObjId, durationSec: 18, force: badForce });
        assert.equal(res.status, 400, `Expected 400 for force=${JSON.stringify(badForce)}`);
      }
      // Creator sending force: true rejected with 403
      const creatorForceRes = await postDur({ storageObjectId: validObjId, durationSec: 18, force: true });
      assert.equal(creatorForceRes.status, 403);
      // Invalid expectedStatus rejected
      const badStatusRes = await postDur({ storageObjectId: validObjId, durationSec: 18, expectedStatus: 'deleted' });
      assert.equal(badStatusRes.status, 400);
      // Invalid expectedCategory rejected
      const badCatRes = await postDur({ storageObjectId: validObjId, durationSec: 18, expectedCategory: 'thumbnail' });
      assert.equal(badCatRes.status, 400);
      // Invalid expectedSlotRevision rejected
      const badRevRes = await postDur({ storageObjectId: validObjId, durationSec: 18, expectedSlotRevision: '2' });
      assert.equal(badRevRes.status, 400);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('enforces zero auto-scan on mount, resilient dashboard decoupling, creator privacy, and zero Node built-ins in edge storage modules', () => {
    const panelSrc = fs.readFileSync(
      path.join(ROOT, 'src/components/admin/MediaMetadataHealthPanel.tsx'),
      'utf8'
    );
    assert.equal(/useEffect\s*\(/.test(panelSrc), false, 'MediaMetadataHealthPanel must NOT auto-scan on mount');

    const dashSrc = fs.readFileSync(
      path.join(ROOT, 'src/components/admin/AdminStorageDashboard.tsx'),
      'utf8'
    );
    assert.ok(dashSrc.includes('<MediaMetadataHealthPanel'));
    assert.ok(dashSrc.includes('admin-mgr-fallback-'));
    assert.ok(dashSrc.includes('Showing last loaded provider metrics (stale)'));

    const creatorMgr = fs.readFileSync(
      path.join(ROOT, 'src/components/studio/CreatorMediaManager.tsx'),
      'utf8'
    );
    assert.equal(/upgrade plan|upgrade storage|storage limit|max storage|remaining space|% of quota|quota used/i.test(creatorMgr), false);

    // Ensure zero Node.js built-ins or pglite imports leak into runtime storage modules
    const storageDir = path.join(ROOT, 'api/_lib/storage');
    for (const file of fs.readdirSync(storageDir)) {
      if (!file.endsWith('.ts') || file.endsWith('.test.ts')) continue;
      const content = fs.readFileSync(path.join(storageDir, file), 'utf8');
      assert.equal(
        /from\s+['"](?:node:|fs|path|crypto|buffer|@electric-sql\/pglite)/.test(content),
        false,
        `Runtime file api/_lib/storage/${file} must not import Node built-ins or test libs`
      );
    }
  });
});
