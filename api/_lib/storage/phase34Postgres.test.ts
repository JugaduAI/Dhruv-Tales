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
    duration_sec integer not null default 180,
    media_ref jsonb not null default '{}'::jsonb,
    audio_ref jsonb,
    video_media_ref jsonb,
    is_deleted boolean not null default false,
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

  insert into public.stories(id, title, title_hi, creator_owner_uid, cover_url, backdrop_url) values
    ('story-a', 'Story A', 'कहानी A', '${UID_CREATOR_A}', 'Dhruv-Tales/creator_a/story-a/cover/cover-v1.webp', 'Dhruv-Tales/creator_a/story-a/cover/backdrop-v1.webp'),
    ('story-b', 'Story B', 'कहानी B', '${UID_CREATOR_B}', null, null);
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

describe('Phase 3.4 — Real Isolated PostgreSQL Verification (@electric-sql/pglite)', () => {
  it('applies Phase 3.2 and Phase 3.3/3.4 migrations cleanly and idempotently (run twice)', async () => {
    const db = await createMigratedDb(true);
    try {
      const { rows } = await db.query<{ proname: string; nargs: number }>(
        `select p.proname, p.pronargs::int as nargs
           from pg_proc p
           join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public'
            and p.proname in (
              'confirm_storage_object_upload',
              'commit_episode_media_selection',
              'restore_storage_object_version',
              'begin_media_deletion_operation',
              'finalize_media_deletion_operation',
              'reconcile_storage_object_associations',
              'get_storage_usage_summary',
              'list_managed_storage_objects_page',
              'get_storage_reconciliation_issues'
            )
          order by p.proname;`
      );
      const byName = new Map(rows.map((r) => [r.proname, r.nargs]));
      assert.equal(byName.get('confirm_storage_object_upload'), 18);
      assert.ok(byName.has('commit_episode_media_selection'));
      assert.ok(byName.has('restore_storage_object_version'));
      assert.ok(byName.has('begin_media_deletion_operation'));
      assert.ok(byName.has('finalize_media_deletion_operation'));
      assert.ok(byName.has('reconcile_storage_object_associations'));
      assert.ok(byName.has('get_storage_usage_summary'));
      assert.ok(byName.has('list_managed_storage_objects_page'));
      assert.ok(byName.has('get_storage_reconciliation_issues'));

      // Verify exact 14-arg Phase 3.2 compatibility works cleanly
      const compat = await db.query<{ res: Record<string, unknown> }>(
        `select public.confirm_storage_object_upload(
          'Dhruv-Tales/creator_a/story-a/ep-1/audio/ep-1-v1.mp3',
          'story-a',
          null,
          '${UID_CREATOR_A}'::uuid,
          'backblaze',
          'audio',
          'audio/mpeg',
          1048576,
          'etag-1',
          'sha-1',
          1,
          'Dhruv-Tales/creator_a/story-a/ep-1/audio/',
          now(),
          false
        ) as res;`
      );
      assert.equal(compat.rows[0].res.outcome, 'confirmed');
      assert.equal(compat.rows[0].res.status, 'active');
      assert.equal(compat.rows[0].res.ownerUid, UID_CREATOR_A);
    } finally {
      await db.close();
    }
  });

  it('links NULL episode_id uploads on episode save, rejects ambiguous/unsupported restores, and reconciles safely', async () => {
    const db = await createMigratedDb(false);
    try {
      const p1 = 'Dhruv-Tales/creator_a/story-a/ep-1/audio/ep-1-v1.mp3';
      const p2 = 'Dhruv-Tales/creator_a/story-a/ep-1/audio/ep-1-v2.mp3';
      const pThumb = 'Dhruv-Tales/creator_a/story-a/cover/cover-v1.webp';
      const pUnlinked = 'Dhruv-Tales/creator_a/story-a/orphan/audio/orphan-v1.mp3';
      const pAmbig = 'Dhruv-Tales/creator_a/story-a/ambig/audio/shared-v1.mp3';

      // Upload v1 with NULL episode_id (simulating brand-new episode creation before save)
      await db.query(
        `select public.confirm_storage_object_upload(
          $1, 'story-a', null, '${UID_CREATOR_A}'::uuid, 'backblaze', 'audio', 'audio/mpeg', 2000,
          'e1', 's1', 1, 'Dhruv-Tales/creator_a/story-a/ep-1/audio/', now(), false, 120, 'orig-v1.mp3', false, '${UID_CREATOR_A}'::uuid
        ) as res;`,
        [p1]
      );
      const v1Id = (
        await db.query<{ id: string }>(`select id from public.storage_objects where object_path = $1;`, [p1])
      ).rows[0].id;

      // Insert the newly created episode row pointing to p1
      await db.query(
        `insert into public.episodes(id, story_id, creator_owner_uid, episode_number, title, duration_sec, media_ref, audio_ref)
         values ('ep-1', 'story-a', '${UID_CREATOR_A}', 1, 'Episode 1', 120, $1::jsonb, $1::jsonb);`,
        [JSON.stringify({ provider: 's3', id: p1, type: 'audio' })]
      );

      // Save-time atomic commit links NULL episode_id to ep-1
      const commitRes = await db.query<{ res: Record<string, unknown> }>(
        `select public.commit_episode_media_selection(
          'story-a', 'ep-1', '${UID_CREATOR_A}'::uuid, 'a@dhruvtales.test', false, $1, null, 120, null, 120
        ) as res;`,
        [p1]
      );
      assert.equal(commitRes.rows[0].res.ok, true);
      assert.equal(commitRes.rows[0].res.linkedCount, 1);

      const linkedRow = await db.query<{ episode_id: string | null }>(
        `select episode_id from public.storage_objects where id = $1::uuid;`,
        [v1Id]
      );
      assert.equal(linkedRow.rows[0].episode_id, 'ep-1');

      // Stage v2 (must NOT touch active v1 or episode row yet!)
      const u2 = await db.query<{ res: { id: string; outcome: string } }>(
        `select public.confirm_storage_object_upload(
          $1, 'story-a', 'ep-1', '${UID_CREATOR_A}'::uuid, 'backblaze', 'audio', 'audio/mpeg', 3000,
          'e2', 's2', 2, 'Dhruv-Tales/creator_a/story-a/ep-1/audio/', now() + interval '1 second', false, 95, 'v2.mp3', true, '${UID_CREATOR_A}'::uuid
        ) as res;`,
        [p2]
      );
      assert.equal(u2.rows[0].res.outcome, 'staged');

      const beforeSaveEp = await db.query<{ audio_ref: { id: string }; duration_sec: number }>(
        `select audio_ref, duration_sec from public.episodes where id = 'ep-1';`
      );
      assert.equal(beforeSaveEp.rows[0].audio_ref.id, p1);
      assert.equal(beforeSaveEp.rows[0].duration_sec, 120);

      // Explicit Save activates staged v2 and supersedes v1 atomically
      const commitV2 = await db.query<{ res: Record<string, unknown> }>(
        `select public.commit_episode_media_selection(
          'story-a', 'ep-1', '${UID_CREATOR_A}'::uuid, 'a@dhruvtales.test', false, $1, null, 95, null, 95, 0, null, null, null
        ) as res;`,
        [p2]
      );
      assert.equal(commitV2.rows[0].res.ok, true);

      const statusRows = await db.query<{ object_path: string; status: string }>(
        `select object_path, status from public.storage_objects where object_path in ($1, $2) order by object_path;`,
        [p1, p2]
      );
      assert.deepEqual(statusRows.rows, [
        { object_path: p1, status: 'superseded' },
        { object_path: p2, status: 'active' },
      ]);

      // Restore v1 returns episodeUpdated=true and updates episode ref & audio_duration_sec back to 120
      const restoreV1 = await db.query<{ res: Record<string, unknown> }>(
        `select public.restore_storage_object_version($1::uuid, '${UID_CREATOR_A}'::uuid, 'a@dhruvtales.test', false, 1, null) as res;`,
        [v1Id]
      );
      assert.equal(restoreV1.rows[0].res.ok, true);
      assert.equal(restoreV1.rows[0].res.episodeUpdated, true);
      assert.equal(restoreV1.rows[0].res.episodeDurationSec, 120);

      // Delayed stale upload issued BEFORE restore stays superseded
      const stale = await db.query<{ res: { outcome: string } }>(
        `select public.confirm_storage_object_upload(
          'Dhruv-Tales/creator_a/story-a/ep-1/audio/ep-1-v3.mp3', 'story-a', 'ep-1', '${UID_CREATOR_A}'::uuid,
          'backblaze', 'audio', 'audio/mpeg', 2500, 'e3', 's3', 3, 'Dhruv-Tales/creator_a/story-a/ep-1/audio/',
          now() - interval '10 minutes', false, 80, 'stale-v3.mp3', false, '${UID_CREATOR_A}'::uuid
        ) as res;`
      );
      assert.equal(stale.rows[0].res.outcome, 'stale_superseded');

      // Reconciliation: exact unlinked vs ambiguous vs thumbnail
      await db.query(
        `insert into public.episodes(id, story_id, creator_owner_uid, episode_number, title, media_ref, audio_ref) values
          ('ep-amb1', 'story-a', '${UID_CREATOR_A}', 2, 'Ambig 1', $1::jsonb, $1::jsonb),
          ('ep-amb2', 'story-a', '${UID_CREATOR_A}', 3, 'Ambig 2', $1::jsonb, $1::jsonb);`,
        [JSON.stringify({ provider: 's3', id: pAmbig, type: 'audio' })]
      );
      await db.query(
        `insert into public.storage_objects(object_path, story_id, episode_id, owner_uid, category, size_bytes, status) values
          ($1, 'story-a', null, '${UID_CREATOR_B}', 'audio', 1000, 'superseded'),
          ($2, 'story-a', null, '${UID_CREATOR_A}', 'audio', 1000, 'superseded'),
          ($3, 'story-a', null, '${UID_CREATOR_A}', 'thumbnail', 500, 'superseded');`,
        [pUnlinked, pAmbig, pThumb]
      );

      await db.query(`select public.reconcile_storage_object_associations();`);
      const flagged = await db.query<{ object_path: string; needs_reconciliation: boolean; owner_uid: string }>(
        `select object_path, needs_reconciliation, owner_uid from public.storage_objects
          where object_path in ($1, $2) order by object_path;`,
        [pUnlinked, pAmbig]
      );
      assert.equal(flagged.rows.find((r) => r.object_path === pUnlinked)?.needs_reconciliation, true);
      assert.equal(flagged.rows.find((r) => r.object_path === pUnlinked)?.owner_uid, UID_CREATOR_A);
      assert.equal(flagged.rows.find((r) => r.object_path === pAmbig)?.needs_reconciliation, true);

      // Restore refuses ambiguous & thumbnail rows
      const ambigId = (
        await db.query<{ id: string }>(`select id from public.storage_objects where object_path = $1;`, [pAmbig])
      ).rows[0].id;
      await assert.rejects(
        db.query(`select public.restore_storage_object_version($1::uuid, '${UID_CREATOR_A}'::uuid, 'a@dhruvtales.test', false, 0, null);`, [ambigId]),
        /DT_CONFLICT|reconciliation|ambiguous/i
      );

      const thumbId = (
        await db.query<{ id: string }>(`select id from public.storage_objects where object_path = $1;`, [pThumb])
      ).rows[0].id;
      await assert.rejects(
        db.query(`select public.restore_storage_object_version($1::uuid, '${UID_CREATOR_A}'::uuid, 'a@dhruvtales.test', false, 0, null);`, [thumbId]),
        /unsupported|thumbnail|episode/i
      );

      // Delete refuses referenced story backdrop_url
      await db.query(
        `insert into public.storage_objects(object_path, story_id, episode_id, owner_uid, category, size_bytes, status)
         values ('Dhruv-Tales/creator_a/story-a/cover/backdrop-v1.webp', 'story-a', null, '${UID_CREATOR_A}', 'thumbnail', 888, 'superseded');`
      );
      const backdropId = (
        await db.query<{ id: string }>(
          `select id from public.storage_objects where object_path = 'Dhruv-Tales/creator_a/story-a/cover/backdrop-v1.webp';`
        )
      ).rows[0].id;
      await assert.rejects(
        db.query(`select public.begin_media_deletion_operation($1::uuid, '${UID_CREATOR_A}'::uuid, false, null);`, [backdropId]),
        /referenced|active/i
      );
    } finally {
      await db.close();
    }
  });

  it('enforces authoritative ownership, admin-on-behalf attribution, story transfer revocation, and independent audio/video durations', async () => {
    const db = await createMigratedDb(false);
    try {
      await db.query(
        `insert into public.episodes(id, story_id, creator_owner_uid, episode_number, title, duration_sec, media_ref, audio_ref, video_media_ref)
         values ('ep-x', 'story-a', '${UID_CREATOR_A}', 1, 'Ep X', 180, '{}'::jsonb, null, null);`
      );

      // Admin uploads audio for Creator A's story -> owner_uid = creatorA, uploaded_by_uid = admin
      const adminUp = await db.query<{ res: { id: string; ownerUid: string; uploadedByUid: string } }>(
        `select public.confirm_storage_object_upload(
          'Dhruv-Tales/creator_a/story-a/ep-x/audio/ep-x-v1.mp3', 'story-a', 'ep-x',
          '${UID_ADMIN}'::uuid, 'backblaze', 'audio', 'audio/mpeg', 4000, 'ea', 'sa', 1,
          'Dhruv-Tales/creator_a/story-a/ep-x/audio/', now(), true, 150, 'admin-a.mp3', false, '${UID_ADMIN}'::uuid
        ) as res;`
      );
      assert.equal(adminUp.rows[0].res.ownerUid, UID_CREATOR_A);
      assert.equal(adminUp.rows[0].res.uploadedByUid, UID_ADMIN);

      // Upload independent video (240s) for same episode — must NOT overwrite audio_duration_sec (150s)
      const vidUp = await db.query<{ res: { ok: boolean; status: string } }>(
        `select public.confirm_storage_object_upload(
          'Dhruv-Tales/creator_a/story-a/ep-x/video/ep-x-v1.mp4', 'story-a', 'ep-x',
          '${UID_CREATOR_A}'::uuid, 'backblaze', 'video', 'video/mp4', 9000, 'ev', 'sv', 1,
          'Dhruv-Tales/creator_a/story-a/ep-x/video/', now(), true, 240, 'vid.mp4', false, '${UID_CREATOR_A}'::uuid
        ) as res;`
      );
      assert.equal(vidUp.rows[0].res.ok, true);
      assert.equal(vidUp.rows[0].res.status, 'active');

      const epDurs = await db.query<{ audio_duration_sec: number; video_duration_sec: number }>(
        `select audio_duration_sec, video_duration_sec from public.episodes where id = 'ep-x';`
      );
      assert.equal(epDurs.rows[0].audio_duration_sec, 150);
      assert.equal(epDurs.rows[0].video_duration_sec, 240);

      // Transfer story-a from Creator A to Creator B
      await db.query(`update public.stories set creator_owner_uid = '${UID_CREATOR_B}' where id = 'story-a';`);

      // Add a superseded file on story-a (with stale owner_uid = creatorA)
      const supId = (
        await db.query<{ id: string }>(
          `insert into public.storage_objects(object_path, story_id, episode_id, owner_uid, category, size_bytes, version, status)
           values ('Dhruv-Tales/creator_a/story-a/ep-x/audio/ep-x-v0.mp3', 'story-a', 'ep-x', '${UID_CREATOR_A}', 'audio', 1234, 1, 'superseded')
           returning id;`
        )
      ).rows[0].id;

      // Former owner Creator A MUST be denied restore & delete
      await assert.rejects(
        db.query(`select public.restore_storage_object_version($1::uuid, '${UID_CREATOR_A}'::uuid, 'a@dhruvtales.test', false, 0, null);`, [supId]),
        /DT_FORBIDDEN|not_owner/i
      );
      await assert.rejects(
        db.query(`select public.begin_media_deletion_operation($1::uuid, '${UID_CREATOR_A}'::uuid, false, null);`, [supId]),
        /DT_FORBIDDEN|not_owner/i
      );

      // Soft-deleted episode restore MUST be refused and roll back cleanly
      await db.query(`update public.episodes set is_deleted = true where id = 'ep-x';`);
      await assert.rejects(
        db.query(`select public.restore_storage_object_version($1::uuid, '${UID_CREATOR_B}'::uuid, 'b@dhruvtales.test', false, 0, null);`, [supId]),
        /deleted|not_found/i
      );
      await db.query(`update public.episodes set is_deleted = false where id = 'ep-x';`);

      // New owner Creator B CAN begin deletion
      const bDel = await db.query<{ res: { ok: boolean; operationId: string } }>(
        `select public.begin_media_deletion_operation($1::uuid, '${UID_CREATOR_B}'::uuid, false, null) as res;`,
        [supId]
      );
      assert.equal(bDel.rows[0].res.ok, true);

      // Mismatched retry operation ID MUST be rejected
      await assert.rejects(
        db.query(
          `select public.begin_media_deletion_operation($1::uuid, '${UID_CREATOR_B}'::uuid, false, '99999999-9999-4999-8999-999999999999'::uuid);`,
          [supId]
        ),
        /DT_CONFLICT|DT_NOT_FOUND|mismatch|operation/i
      );
    } finally {
      await db.close();
    }
  });

  it('enforces strictly terminal deletion state machine and zero duplicate audits', async () => {
    const db = await createMigratedDb(false);
    try {
      const supId = (
        await db.query<{ id: string }>(
          `insert into public.storage_objects(object_path, story_id, episode_id, owner_uid, category, size_bytes, version, status)
           values ('Dhruv-Tales/creator_a/story-a/ep-t/audio/ep-t-v1.mp3', 'story-a', null, '${UID_CREATOR_A}', 'audio', 5000, 1, 'superseded')
           returning id;`
        )
      ).rows[0].id;

      const b = await db.query<{ res: { operationId: string } }>(
        `select public.begin_media_deletion_operation($1::uuid, '${UID_CREATOR_A}'::uuid, false, null) as res;`,
        [supId]
      );
      const opId = b.rows[0].res.operationId;

      // Checkpoint to storage_deleted
      const sd = await db.query<{ res: { status: string } }>(
        `select public.finalize_media_deletion_operation(
          $1::uuid, 'storage_deleted', '${UID_CREATOR_A}'::uuid, 'a@dhruvtales.test', 1, 1, 0, true, 'not_attempted', null, false
        ) as res;`,
        [opId]
      );
      assert.equal(sd.rows[0].res.status, 'storage_deleted');

      // Late failed callback MUST NOT downgrade storage_deleted!
      const lateFail = await db.query<{ res: { status: string; ignored?: boolean } }>(
        `select public.finalize_media_deletion_operation(
          $1::uuid, 'failed', '${UID_CREATOR_A}'::uuid, 'a@dhruvtales.test', 1, 0, 0, false, 'not_attempted', 'late timeout', false
        ) as res;`,
        [opId]
      );
      assert.equal(lateFail.rows[0].res.status, 'storage_deleted');

      // Complete operation
      const done = await db.query<{ res: { status: string } }>(
        `select public.finalize_media_deletion_operation(
          $1::uuid, 'completed', '${UID_CREATOR_A}'::uuid, 'a@dhruvtales.test', 1, 1, 0, true, 'purged', null, true
        ) as res;`,
        [opId]
      );
      assert.equal(done.rows[0].res.status, 'completed');

      const auditsAfterDone = await db.query<{ cnt: string }>(
        `select count(*)::text as cnt from public.audit_logs where target_id = $1;`,
        [supId]
      );

      // Delayed failed AND cancelled callbacks MUST remain completed with ZERO extra audit rows
      const afterFail = await db.query<{ res: { status: string } }>(
        `select public.finalize_media_deletion_operation(
          $1::uuid, 'failed', '${UID_CREATOR_A}'::uuid, 'a@dhruvtales.test', 1, 0, 0, false, 'failed', 'delayed err', false
        ) as res;`,
        [opId]
      );
      const afterCancel = await db.query<{ res: { status: string } }>(
        `select public.finalize_media_deletion_operation(
          $1::uuid, 'cancelled', '${UID_CREATOR_A}'::uuid, 'a@dhruvtales.test', 1, 0, 0, false, 'not_attempted', 'delayed cancel', false
        ) as res;`,
        [opId]
      );
      assert.equal(afterFail.rows[0].res.status, 'completed');
      assert.equal(afterCancel.rows[0].res.status, 'completed');

      const auditsAfterLate = await db.query<{ cnt: string }>(
        `select count(*)::text as cnt from public.audit_logs where target_id = $1;`,
        [supId]
      );
      assert.equal(auditsAfterLate.rows[0].cnt, auditsAfterDone.rows[0].cnt);
    } finally {
      await db.close();
    }
  });

  it('aggregates >2,000 rows accurately via DB-side RPCs with zero creator quota fields', async () => {
    const db = await createMigratedDb(false);
    try {
      // Insert 2,150 rows (2,100 superseded x 100 bytes + 50 active x 200 bytes = 220,000 bytes)
      await db.exec(`
        insert into public.storage_objects(object_path, story_id, episode_id, owner_uid, category, size_bytes, version, status)
        select
          'Dhruv-Tales/creator_a/story-a/bulk/audio/ep-' || g || '-v1.mp3',
          'story-a',
          null,
          '${UID_CREATOR_A}'::uuid,
          'audio',
          case when g <= 50 then 200 else 100 end,
          g,
          case when g <= 50 then 'active' else 'superseded' end
        from generate_series(1, 2150) as g;
      `);

      const summary = await db.query<{ res: Record<string, unknown> }>(
        `select public.get_storage_usage_summary('${UID_CREATOR_A}'::uuid) as res;`
      );
      const s = summary.rows[0].res;
      assert.equal(Number(s.distinctObjectCount), 2150);
      assert.equal(Number(s.activeFileCount), 50);
      assert.equal(Number(s.archivedFileCount), 2100);
      assert.equal(Number(s.totalUsedBytes), 220000);
      assert.equal(Number(s.activeAudioBytes), 10000);
      assert.equal(Number(s.archivedAudioBytes), 210000);

      // Strictly ZERO quota/limit/remaining/percent keys
      const serialized = JSON.stringify(s).toLowerCase();
      for (const forbidden of ['quota', 'limit', 'remaining', 'percent']) {
        assert.equal(serialized.includes(forbidden), false, `Found forbidden key substring: ${forbidden}`);
      }

      const pageRes = await db.query<{ res: { pagination: { totalItems: number }; items: unknown[] } }>(
        `select public.list_managed_storage_objects_page('${UID_CREATOR_A}'::uuid, null, null, null, null, null, 'newest', 2, 25) as res;`
      );
      assert.equal(pageRes.rows[0].res.pagination.totalItems, 2150);
      assert.equal(pageRes.rows[0].res.items.length, 25);
    } finally {
      await db.close();
    }
  });

  it('aborts standalone rollback on unfinished destructive ops and succeeds cleanly once resolved (preserving audit/op history & 14-arg compat)', async () => {
    const db = await createMigratedDb(false);
    try {
      const supId = (
        await db.query<{ id: string }>(
          `insert into public.storage_objects(object_path, story_id, episode_id, owner_uid, category, size_bytes, version, status)
           values ('Dhruv-Tales/creator_a/story-a/rb/audio/rb-v1.mp3', 'story-a', null, '${UID_CREATOR_A}', 'audio', 1000, 1, 'superseded')
           returning id;`
        )
      ).rows[0].id;

      const op = await db.query<{ res: { operationId: string } }>(
        `select public.begin_media_deletion_operation($1::uuid, '${UID_CREATOR_A}'::uuid, false, null) as res;`,
        [supId]
      );
      const opId = op.rows[0].res.operationId;

      // Rollback MUST abort while operation is pending / storage row is pending_delete
      await assert.rejects(db.exec(PHASE_33_ROLLBACK_SQL), /DT_ROLLBACK_ABORTED/);

      // Complete operation cleanly
      await db.query(
        `select public.finalize_media_deletion_operation(
          $1::uuid, 'completed', '${UID_CREATOR_A}'::uuid, 'a@dhruvtales.test', 1, 1, 0, true, 'purged', null, false
        );`,
        [opId]
      );

      // Now rollback MUST succeed
      await db.exec(PHASE_33_ROLLBACK_SQL);

      // Audit logs and media_deletion_operations history MUST be preserved
      const opCount = await db.query<{ cnt: string }>(`select count(*)::text as cnt from public.media_deletion_operations;`);
      const auditCount = await db.query<{ cnt: string }>(`select count(*)::text as cnt from public.audit_logs;`);
      assert.ok(Number(opCount.rows[0].cnt) >= 1);
      assert.ok(Number(auditCount.rows[0].cnt) >= 1);

      // Exact Phase 3.2 14-arg confirm_storage_object_upload signature restored and working
      const fnCheck = await db.query<{ nargs: number }>(
        `select p.pronargs::int as nargs
           from pg_proc p
           join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public' and p.proname = 'confirm_storage_object_upload';`
      );
      assert.equal(fnCheck.rows[0].nargs, 14);

      const postRb = await db.query<{ res: { outcome: string } }>(
        `select public.confirm_storage_object_upload(
          'Dhruv-Tales/creator_a/story-a/post-rb/audio/ep-1-v1.mp3',
          'story-a',
          null,
          '${UID_CREATOR_A}'::uuid,
          'backblaze',
          'audio',
          'audio/mpeg',
          2048,
          'erb',
          'srb',
          1,
          'Dhruv-Tales/creator_a/story-a/post-rb/audio/',
          now(),
          false
        ) as res;`
      );
      assert.equal(postRb.rows[0].res.outcome, 'confirmed');
    } finally {
      await db.close();
    }
  });
});
