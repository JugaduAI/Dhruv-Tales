import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import {
  parseStrictNonNegativeRevision,
  resolveEpisodeOptionalFieldUpdates,
  sanitizeEpisodePayload,
} from '../adminCmsCore.js';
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
const PHASE_33_ROLLBACK_SQL = fs.readFileSync(
  path.join(ROOT, 'supabase/rollback/20261229160500_phase3_3_media_manager_restore_delete_rollback.sql'),
  'utf8'
);

const UID_CREATOR_A = '11111111-1111-4111-8111-111111111111';
const UID_CREATOR_B = '22222222-2222-4222-8222-222222222222';
const UID_ADMIN = '33333333-3333-4333-8333-333333333333';

const SAMPLE_CHOICE_POINT = {
  id: 'cp-ep-1',
  triggerAtEnd: true,
  promptEn: 'Which door do you open?',
  promptHi: 'आप कौन सा दरवाजा खोलते हैं?',
  options: [
    { id: 'opt-1', labelEn: 'Gold Door', labelHi: 'सोने का दरवाजा', nextEpisodeId: 'ep-2' },
    { id: 'opt-2', labelEn: 'Iron Door', labelHi: 'लोहे का दरवाजा', nextEpisodeId: 'ep-3' },
  ],
};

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

  insert into auth.users(id) values ('${UID_CREATOR_A}'), ('${UID_CREATOR_B}'), ('${UID_ADMIN}');
  insert into public.profiles(id, email, display_name, user_code, role) values
    ('${UID_CREATOR_A}', 'a@dhruvtales.test', 'Creator A', 'CR-001', 'creator'),
    ('${UID_CREATOR_B}', 'b@dhruvtales.test', 'Creator B', 'CR-002', 'creator'),
    ('${UID_ADMIN}', 'admin@dhruvtales.test', 'Chief Admin', 'AD-001', 'admin');
  insert into public.stories(id, title, title_hi, creator_owner_uid) values
    ('story-a', 'Story A', 'कहानी A', '${UID_CREATOR_A}');
`;

async function createDb(repeatPhase33 = false): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(BOOTSTRAP_SQL);
  await db.exec(PHASE_32_SQL);
  await db.exec(PHASE_33_SQL);
  if (repeatPhase33) await db.exec(PHASE_33_SQL);
  return db;
}

async function confirmUpload(
  db: PGlite,
  args: {
    objectPath: string;
    episodeId?: string | null;
    category?: 'audio' | 'video';
    version: number;
    durationSec?: number | null;
    stageOnly?: boolean;
  }
): Promise<string> {
  const cat = args.category ?? 'audio';
  const slotPrefix = args.objectPath.slice(0, args.objectPath.lastIndexOf('/') + 1);
  await db.query(
    `select public.confirm_storage_object_upload(
      $1, 'story-a', $2, '${UID_CREATOR_A}'::uuid, 'backblaze', $3, $4, $5::bigint,
      $6, $7, $8::integer, $9, now(), false, $10::integer, $11, $12::boolean, '${UID_CREATOR_A}'::uuid
    ) as res;`,
    [
      args.objectPath,
      args.episodeId ?? null,
      cat,
      cat === 'video' ? 'video/mp4' : 'audio/mpeg',
      2048 * args.version,
      `e-${cat}-${args.version}`,
      `s-${cat}-${args.version}`,
      args.version,
      slotPrefix,
      args.durationSec ?? null,
      `file-v${args.version}.${cat === 'video' ? 'mp4' : 'mp3'}`,
      Boolean(args.stageOnly),
    ]
  );
  const idRes = await db.query<{ id: string }>(
    `select id from public.storage_objects where object_path = $1;`,
    [args.objectPath]
  );
  return idRes.rows[0].id;
}

async function saveAtomic33(
  db: PGlite,
  args: {
    mode: 'create' | 'update';
    episodeId: string;
    actorUid?: string;
    actorIsAdmin?: boolean;
    episodeNumber?: number;
    title?: string;
    titleHi?: string;
    description?: string;
    descriptionHi?: string;
    durationSec?: number;
    priceStars?: number;
    isEnding?: boolean;
    choicePoint?: Record<string, unknown> | null;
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
    updateChoicePoint?: boolean;
    updateIsEnding?: boolean;
    updateTitleHi?: boolean;
    updateDescription?: boolean;
    updateDescriptionHi?: boolean;
    updateDurationSec?: boolean;
    updatePriceStars?: boolean;
    updateEpisodeNumber?: boolean;
  }
): Promise<Record<string, unknown>> {
  const res = await db.query<{ res: Record<string, unknown> }>(
    `select public.save_episode_with_media_atomic(
      $1, 'story-a', $2, $3::uuid, 'actor@dhruvtales.test', $4::boolean,
      $5::integer, $6, $7, $8, $9, $10::integer, $11::integer, $12::boolean, $13::jsonb,
      $14::jsonb, $15::jsonb, $16::integer, $17::integer,
      $18::integer, $19::integer, $20, $21, $22::boolean, $23::boolean,
      $24::boolean, $25::boolean, $26::boolean, $27::boolean, $28::boolean,
      $29::boolean, $30::boolean, $31::boolean
    ) as res;`,
    [
      args.mode,
      args.episodeId,
      args.actorUid ?? UID_ADMIN,
      args.actorIsAdmin ?? true,
      args.episodeNumber ?? 1,
      args.title ?? 'Episode 1',
      args.titleHi ?? 'एपिसोड 1',
      args.description ?? 'Original desc',
      args.descriptionHi ?? 'मूल विवरण',
      args.durationSec ?? 120,
      args.priceStars ?? 0,
      args.isEnding ?? false,
      args.choicePoint ? JSON.stringify(args.choicePoint) : null,
      args.audioRef ? JSON.stringify(args.audioRef) : null,
      args.videoRef ? JSON.stringify(args.videoRef) : null,
      args.audioDurationSec ?? null,
      args.videoDurationSec ?? null,
      args.expectedAudioRevision ?? null,
      args.expectedVideoRevision ?? null,
      args.expectedAudioPath ?? null,
      args.expectedVideoPath ?? null,
      args.updateAudioSlot ?? false,
      args.updateVideoSlot ?? false,
      args.updateChoicePoint ?? false,
      args.updateIsEnding ?? false,
      args.updateTitleHi ?? true,
      args.updateDescription ?? true,
      args.updateDescriptionHi ?? true,
      args.updateDurationSec ?? true,
      args.updatePriceStars ?? true,
      args.updateEpisodeNumber ?? true,
    ]
  );
  return res.rows[0].res;
}

describe('Phase 3.6 — Interactive Data Preservation & Strict OCC (Real PostgreSQL via PGlite)', () => {
  it('preserves choice_point and is_ending across Admin metadata, media, duration, and price edits; supports explicit updates/clears', async () => {
    const db = await createDb();
    try {
      const a1 = 'Dhruv-Tales/creator_a/story-a/ep-int/audio/ep-v1.mp3';
      const a2 = 'Dhruv-Tales/creator_a/story-a/ep-int/audio/ep-v2.mp3';
      const v1 = 'Dhruv-Tales/creator_a/story-a/ep-int/video/ep-v1.mp4';
      await confirmUpload(db, { objectPath: a1, version: 1, durationSec: 120, stageOnly: true });

      const created = await saveAtomic33(db, {
        mode: 'create',
        episodeId: 'ep-int',
        title: 'Interactive Ep 1',
        durationSec: 120,
        priceStars: 15,
        isEnding: true,
        choicePoint: SAMPLE_CHOICE_POINT,
        audioRef: { provider: 's3', id: a1, type: 'audio' },
        audioDurationSec: 120,
        updateAudioSlot: true,
        updateVideoSlot: false,
        updateChoicePoint: true,
        updateIsEnding: true,
      });
      assert.equal(created.isInteractive, true);

      // 1. Admin title-only edit (omitting choicePoint & isEnding)
      await saveAtomic33(db, {
        mode: 'update',
        episodeId: 'ep-int',
        title: 'Title Updated',
        choicePoint: null,
        isEnding: false,
        updateAudioSlot: false,
        updateVideoSlot: false,
        updateChoicePoint: false,
        updateIsEnding: false,
        updateTitleHi: false,
        updateDescription: false,
        updateDescriptionHi: false,
        updateDurationSec: false,
        updatePriceStars: false,
        updateEpisodeNumber: false,
      });

      // 2. Admin description-only edit
      await saveAtomic33(db, {
        mode: 'update',
        episodeId: 'ep-int',
        title: 'Title Updated',
        description: 'New description only',
        updateDescription: true,
        updateTitleHi: false,
        updateDescriptionHi: false,
        updateDurationSec: false,
        updatePriceStars: false,
        updateEpisodeNumber: false,
      });

      // 3. Admin duration-only edit (no managed media change)
      await saveAtomic33(db, {
        mode: 'update',
        episodeId: 'ep-int',
        title: 'Title Updated',
        durationSec: 215,
        updateDurationSec: true,
        updateTitleHi: false,
        updateDescription: false,
        updateDescriptionHi: false,
        updatePriceStars: false,
        updateEpisodeNumber: false,
      });

      // 4. Admin price-only edit
      await saveAtomic33(db, {
        mode: 'update',
        episodeId: 'ep-int',
        title: 'Title Updated',
        priceStars: 25,
        updatePriceStars: true,
        updateTitleHi: false,
        updateDescription: false,
        updateDescriptionHi: false,
        updateDurationSec: false,
        updateEpisodeNumber: false,
      });

      // 5. Admin audio replacement preserving interactive data
      await confirmUpload(db, { objectPath: a2, episodeId: 'ep-int', version: 2, durationSec: 185, stageOnly: true });
      await saveAtomic33(db, {
        mode: 'update',
        episodeId: 'ep-int',
        title: 'Title Updated',
        audioRef: { provider: 's3', id: a2, type: 'audio' },
        audioDurationSec: 185,
        expectedAudioRevision: 1,
        expectedAudioPath: a1,
        updateAudioSlot: true,
        updateVideoSlot: false,
        updateTitleHi: false,
        updateDescription: false,
        updateDescriptionHi: false,
        updateDurationSec: false,
        updatePriceStars: false,
        updateEpisodeNumber: false,
      });

      // 6. Admin video replacement preserving interactive data & audio slot
      await confirmUpload(db, { objectPath: v1, episodeId: 'ep-int', category: 'video', version: 1, durationSec: 190, stageOnly: true });
      await saveAtomic33(db, {
        mode: 'update',
        episodeId: 'ep-int',
        title: 'Title Updated',
        videoRef: { provider: 's3', id: v1, type: 'video' },
        videoDurationSec: 190,
        expectedVideoRevision: 0,
        expectedVideoPath: null,
        updateAudioSlot: false,
        updateVideoSlot: true,
        updateTitleHi: false,
        updateDescription: false,
        updateDescriptionHi: false,
        updateDurationSec: false,
        updatePriceStars: false,
        updateEpisodeNumber: false,
      });

      const afterEdits = await db.query<{
        title: string;
        description: string;
        price_stars: number;
        is_ending: boolean;
        choice_point: { id: string } | null;
        audio_ref: { id: string };
        video_media_ref: { id: string };
        is_interactive: boolean;
      }>(
        `select e.title, e.description, e.price_stars, e.is_ending, e.choice_point, e.audio_ref, e.video_media_ref, s.is_interactive
           from public.episodes e join public.stories s on s.id = e.story_id
          where e.id = 'ep-int';`
      );
      assert.equal(afterEdits.rows[0].title, 'Title Updated');
      assert.equal(afterEdits.rows[0].description, 'New description only');
      assert.equal(afterEdits.rows[0].price_stars, 25);
      assert.equal(afterEdits.rows[0].is_ending, true);
      assert.equal(afterEdits.rows[0].choice_point?.id, 'cp-ep-1');
      assert.equal(afterEdits.rows[0].audio_ref.id, a2);
      assert.equal(afterEdits.rows[0].video_media_ref.id, v1);
      assert.equal(afterEdits.rows[0].is_interactive, true);

      // 7. Explicit is_ending = false succeeds while preserving choice_point
      await saveAtomic33(db, {
        mode: 'update',
        episodeId: 'ep-int',
        title: 'Title Updated',
        isEnding: false,
        updateIsEnding: true,
        updateChoicePoint: false,
        updateTitleHi: false,
        updateDescription: false,
        updateDescriptionHi: false,
        updateDurationSec: false,
        updatePriceStars: false,
        updateEpisodeNumber: false,
      });
      const afterUnEnd = await db.query<{ is_ending: boolean; choice_point: { id: string } | null }>(
        `select is_ending, choice_point from public.episodes where id = 'ep-int';`
      );
      assert.equal(afterUnEnd.rows[0].is_ending, false);
      assert.equal(afterUnEnd.rows[0].choice_point?.id, 'cp-ep-1');

      // 8. Accidental choice_point = null without updateChoicePoint preserves choice_point
      await saveAtomic33(db, {
        mode: 'update',
        episodeId: 'ep-int',
        title: 'Title Updated',
        choicePoint: null,
        updateChoicePoint: false,
      });
      const afterAccidentalNull = await db.query<{ choice_point: { id: string } | null }>(
        `select choice_point from public.episodes where id = 'ep-int';`
      );
      assert.equal(afterAccidentalNull.rows[0].choice_point?.id, 'cp-ep-1');

      // 9. Explicit authorized clear removes choice_point and logs audit flag
      await saveAtomic33(db, {
        mode: 'update',
        episodeId: 'ep-int',
        title: 'Title Updated',
        choicePoint: null,
        updateChoicePoint: true,
      });
      const afterClear = await db.query<{ choice_point: null; is_interactive: boolean }>(
        `select e.choice_point, s.is_interactive from public.episodes e join public.stories s on s.id = e.story_id where e.id = 'ep-int';`
      );
      assert.equal(afterClear.rows[0].choice_point, null);
      assert.equal(afterClear.rows[0].is_interactive, false);

      const clearAudit = await db.query<{ details: { choicePointCleared?: boolean } }>(
        `select details from public.audit_logs where target_id = 'ep-int' order by created_at desc limit 1;`
      );
      assert.equal(clearAudit.rows[0].details.choicePointCleared, true);
    } finally {
      await db.close();
    }
  });

  it('blocks stale Apply to Episode & Restore races for both audio and video, preserves staged files, and enforces strict non-null revisions', async () => {
    const db = await createDb();
    try {
      const a1 = 'Dhruv-Tales/creator_a/story-a/ep-occ/audio/ep-v1.mp3';
      const a3 = 'Dhruv-Tales/creator_a/story-a/ep-occ/audio/ep-v3.mp3';
      const a4 = 'Dhruv-Tales/creator_a/story-a/ep-occ/audio/ep-v4.mp3';
      const v1 = 'Dhruv-Tales/creator_a/story-a/ep-occ/video/ep-v1.mp4';
      const v3 = 'Dhruv-Tales/creator_a/story-a/ep-occ/video/ep-v3.mp4';
      const v4 = 'Dhruv-Tales/creator_a/story-a/ep-occ/video/ep-v4.mp4';

      const a1Id = await confirmUpload(db, { objectPath: a1, version: 1, durationSec: 100, stageOnly: true });
      const v1Id = await confirmUpload(db, { objectPath: v1, category: 'video', version: 1, durationSec: 110, stageOnly: true });
      await saveAtomic33(db, {
        mode: 'create',
        episodeId: 'ep-occ',
        audioRef: { provider: 's3', id: a1, type: 'audio' },
        videoRef: { provider: 's3', id: v1, type: 'video' },
        audioDurationSec: 100,
        videoDurationSec: 110,
        updateAudioSlot: true,
        updateVideoSlot: true,
      });

      // Stage v3 audio & video while rev is 1
      await confirmUpload(db, { objectPath: a3, version: 3, durationSec: 130, stageOnly: true });
      await confirmUpload(db, { objectPath: v3, category: 'video', version: 3, durationSec: 135, stageOnly: true });

      // Missing/null and negative expected revisions MUST be rejected on staged activation & atomic update
      await assert.rejects(
        () =>
          db.query(
            `select public.commit_episode_media_selection('story-a', 'ep-occ', '${UID_CREATOR_A}'::uuid, 'a@test', false, $1, null, 130, null, 130, null, null, null, null);`,
            [a3]
          ),
        /DT_INVALID:missing_expected_revision/
      );
      await assert.rejects(
        () =>
          db.query(
            `select public.commit_episode_media_selection('story-a', 'ep-occ', '${UID_CREATOR_A}'::uuid, 'a@test', false, $1, null, 130, null, 130, -1, null, null, null);`,
            [a3]
          ),
        /DT_INVALID:invalid_expected_revision/
      );
      await assert.rejects(
        () =>
          saveAtomic33(db, {
            mode: 'update',
            episodeId: 'ep-occ',
            audioRef: { provider: 's3', id: a3, type: 'audio' },
            expectedAudioRevision: null,
            updateAudioSlot: true,
            updateVideoSlot: false,
          }),
        /DT_INVALID:missing_expected_revision/
      );

      // Concurrent session commits v4 audio & v4 video -> both revisions become 2
      await confirmUpload(db, { objectPath: a4, episodeId: 'ep-occ', version: 4, durationSec: 140, stageOnly: true });
      await confirmUpload(db, { objectPath: v4, episodeId: 'ep-occ', category: 'video', version: 4, durationSec: 145, stageOnly: true });
      await saveAtomic33(db, {
        mode: 'update',
        episodeId: 'ep-occ',
        audioRef: { provider: 's3', id: a4, type: 'audio' },
        videoRef: { provider: 's3', id: v4, type: 'video' },
        audioDurationSec: 140,
        videoDurationSec: 145,
        expectedAudioRevision: 1,
        expectedVideoRevision: 1,
        updateAudioSlot: true,
        updateVideoSlot: true,
      });

      // Stale Apply to Episode for v3 audio (captured at rev 1) MUST be rejected; v4 stays active & v3 stays staged
      await assert.rejects(
        () =>
          db.query(
            `select public.commit_episode_media_selection('story-a', 'ep-occ', '${UID_CREATOR_A}'::uuid, 'a@test', false, $1, null, 130, null, 130, 1, null, $2, null);`,
            [a3, a1]
          ),
        /DT_CONFLICT:stale_media_revision/
      );
      // Stale Apply to Episode for v3 video (captured at rev 1) MUST be rejected
      await assert.rejects(
        () =>
          db.query(
            `select public.commit_episode_media_selection('story-a', 'ep-occ', '${UID_CREATOR_A}'::uuid, 'a@test', false, null, $1, null, 135, 135, null, 1, null, $2);`,
            [v3, v1]
          ),
        /DT_CONFLICT:stale_media_revision/
      );

      // Verify staged v3 rows are still staged (never deleted) and v4 remains active
      const states = await db.query<{ object_path: string; status: string }>(
        `select object_path, status from public.storage_objects where object_path in ($1, $2, $3, $4) order by object_path;`,
        [a3, a4, v3, v4]
      );
      assert.deepEqual(states.rows, [
        { object_path: a3, status: 'staged' },
        { object_path: a4, status: 'active' },
        { object_path: v3, status: 'staged' },
        { object_path: v4, status: 'active' },
      ]);

      // Restore with missing or negative or stale expected_revision MUST be rejected
      await assert.rejects(
        () =>
          db.query(
            `select public.restore_storage_object_version($1::uuid, '${UID_CREATOR_A}'::uuid, 'a@test', false, null, null);`,
            [a1Id]
          ),
        /DT_INVALID:missing_expected_revision/
      );
      await assert.rejects(
        () =>
          db.query(
            `select public.restore_storage_object_version($1::uuid, '${UID_CREATOR_A}'::uuid, 'a@test', false, -2, null);`,
            [a1Id]
          ),
        /DT_INVALID:invalid_expected_revision/
      );
      await assert.rejects(
        () =>
          db.query(
            `select public.restore_storage_object_version($1::uuid, '${UID_CREATOR_A}'::uuid, 'a@test', false, 1, $2);`,
            [a1Id, a1]
          ),
        /DT_CONFLICT:stale_media_revision/
      );

      // Fresh restore of audio v1 at rev 2 succeeds -> audio rev becomes 3, video stays rev 2
      const restA = await db.query<{ res: { audioMediaRevision: number; videoMediaRevision: number } }>(
        `select public.restore_storage_object_version($1::uuid, '${UID_CREATOR_A}'::uuid, 'a@test', false, 2, $2) as res;`,
        [a1Id, a4]
      );
      assert.equal(restA.rows[0].res.audioMediaRevision, 3);
      assert.equal(restA.rows[0].res.videoMediaRevision, 2);

      // Apply v3 audio captured BEFORE restore (rev 2) MUST be blocked by restore bump
      await assert.rejects(
        () =>
          db.query(
            `select public.commit_episode_media_selection('story-a', 'ep-occ', '${UID_CREATOR_A}'::uuid, 'a@test', false, $1, null, 130, null, 130, 2, null, $2, null);`,
            [a3, a4]
          ),
        /DT_CONFLICT:stale_media_revision/
      );

      // Fresh Apply v3 audio at rev 3 succeeds cleanly
      const applyFresh = await db.query<{ res: { ok: boolean; audioMediaRevision: number } }>(
        `select public.commit_episode_media_selection('story-a', 'ep-occ', '${UID_CREATOR_A}'::uuid, 'a@test', false, $1, null, 130, null, 130, 3, null, $2, null) as res;`,
        [a3, a1]
      );
      assert.equal(applyFresh.rows[0].res.ok, true);
      assert.equal(applyFresh.rows[0].res.audioMediaRevision, 4);

      // Fresh restore of video v1 at rev 2 succeeds cleanly
      const restV = await db.query<{ res: { videoMediaRevision: number } }>(
        `select public.restore_storage_object_version($1::uuid, '${UID_CREATOR_A}'::uuid, 'a@test', false, 2, $2) as res;`,
        [v1Id, v4]
      );
      assert.equal(restV.rows[0].res.videoMediaRevision, 3);
    } finally {
      await db.close();
    }
  });

  it('accepts valid revision 0, ignores stale revision on untouched slots, preserves rollback safety, and enforces zero creator quotas', async () => {
    const db = await createDb(true);
    try {
      const a1 = 'Dhruv-Tales/creator_a/story-a/ep-z/audio/ep-v1.mp3';
      const v1 = 'Dhruv-Tales/creator_a/story-a/ep-z/video/ep-v1.mp4';
      await confirmUpload(db, { objectPath: a1, version: 1, durationSec: 90, stageOnly: true });
      await db.query(
        `insert into public.episodes(id, story_id, creator_owner_uid, episode_number, title, duration_sec, media_ref, audio_ref, audio_media_revision, video_media_revision)
         values ('ep-z', 'story-a', '${UID_CREATOR_A}', 1, 'Ep Zero', 90, '{}'::jsonb, null, 0, 0);`
      );

      // Valid revision 0 succeeds for staged activation
      const c0 = await db.query<{ res: { ok: boolean; audioMediaRevision: number } }>(
        `select public.commit_episode_media_selection('story-a', 'ep-z', '${UID_CREATOR_A}'::uuid, 'a@test', false, $1, null, 90, null, 90, 0, null, null, null) as res;`,
        [a1]
      );
      assert.equal(c0.rows[0].res.ok, true);
      assert.equal(c0.rows[0].res.audioMediaRevision, 1);

      // Video-only update with stale expectedAudioRevision=-99? No, negative is always invalid; stale non-negative (0) MUST be ignored when updateAudioSlot=false
      await confirmUpload(db, { objectPath: v1, category: 'video', version: 1, durationSec: 95, stageOnly: true });
      const vOnly = await saveAtomic33(db, {
        mode: 'update',
        episodeId: 'ep-z',
        videoRef: { provider: 's3', id: v1, type: 'video' },
        videoDurationSec: 95,
        expectedAudioRevision: 0, // stale on untouched audio slot
        expectedVideoRevision: 0, // valid on modified video slot
        updateAudioSlot: false,
        updateVideoSlot: true,
      });
      assert.equal(vOnly.audioMediaRevision, 1);
      assert.equal(vOnly.videoMediaRevision, 1);

      // Active deletion blocked
      const a1Id = (
        await db.query<{ id: string }>(`select id from public.storage_objects where object_path = $1;`, [a1])
      ).rows[0].id;
      await assert.rejects(
        () => db.query(`select public.begin_media_deletion_operation($1::uuid, '${UID_CREATOR_A}'::uuid, false, null);`, [a1Id]),
        /DT_CONFLICT|active/i
      );

      // Zero creator quota columns exist in profiles or storage_objects
      const quotaCols = await db.query<{ column_name: string }>(
        `select column_name from information_schema.columns
          where table_schema = 'public'
            and table_name in ('profiles', 'storage_objects')
            and column_name ilike '%quota%';`
      );
      assert.equal(quotaCols.rows.length, 0);

      // Rollback guard & clean rollback restore Phase 3.2 14-arg upload compat
      await db.exec(PHASE_33_ROLLBACK_SQL);
      const compat = await db.query<{ res: { outcome: string; status: string } }>(
        `select public.confirm_storage_object_upload(
          'Dhruv-Tales/creator_a/story-a/ep-rb/audio/ep-v1.mp3',
          'story-a', null, '${UID_CREATOR_A}'::uuid, 'backblaze', 'audio', 'audio/mpeg', 2048,
          'e-rb', 's-rb', 1, 'Dhruv-Tales/creator_a/story-a/ep-rb/audio/', now(), false
        ) as res;`
      );
      assert.equal(compat.rows[0].res.outcome, 'confirmed');
      assert.equal(compat.rows[0].res.status, 'active');
    } finally {
      await db.close();
    }
  });
});

describe('Phase 3.6 — Shared Validation, Handler Requests & Runtime Parity', () => {
  it('strictly validates expected revisions and never silently floors or drops invalid inputs', () => {
    assert.deepEqual(parseStrictNonNegativeRevision(0), { present: true, valid: true, value: 0 });
    assert.deepEqual(parseStrictNonNegativeRevision(7), { present: true, valid: true, value: 7 });
    assert.deepEqual(parseStrictNonNegativeRevision(undefined), { present: false, valid: true, value: null });
    assert.deepEqual(parseStrictNonNegativeRevision(null), { present: false, valid: true, value: null });
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1', true, {}, []]) {
      const res = parseStrictNonNegativeRevision(bad);
      assert.equal(res.valid, false, `Expected ${String(bad)} to be invalid`);
    }
  });

  it('preserves omitted interactive/optional fields in sanitizeEpisodePayload & resolveEpisodeOptionalFieldUpdates', () => {
    const adminTitleOnly = sanitizeEpisodePayload(
      {
        id: 'ep-1',
        storyId: 'story-a',
        title: 'Only Title Changed',
        provider: 's3',
        mediaType: 'audio',
        mediaId: 'Dhruv-Tales/creator_a/story-a/ep-1/audio/ep-v1.mp3',
        updateAudioSlot: false,
        updateVideoSlot: false,
      },
      { isEdit: true, actorUid: UID_ADMIN, nowIso: '2026-12-30T00:00:00.000Z' }
    );
    assert.equal(adminTitleOnly.ok, true);
    if (!adminTitleOnly.ok) return;
    assert.equal('choice_point' in adminTitleOnly.row, false);
    assert.equal('is_ending' in adminTitleOnly.row, false);
    assert.equal('audio_ref' in adminTitleOnly.row, false);
    assert.equal('video_media_ref' in adminTitleOnly.row, false);
    assert.equal(adminTitleOnly.fieldUpdates.updateChoicePoint, false);
    assert.equal(adminTitleOnly.fieldUpdates.updateIsEnding, false);

    // Accidental choicePoint: null with omitted isEnding preserves both existing fields
    const accidental = resolveEpisodeOptionalFieldUpdates(
      { choicePoint: null },
      true
    );
    assert.equal(accidental.updateChoicePoint, false);
    assert.equal(accidental.updateIsEnding, false);

    // Explicit isEnding: false updates is_ending while still preserving choicePoint
    const explicitEndingFalse = resolveEpisodeOptionalFieldUpdates(
      { choicePoint: null, isEnding: false },
      true
    );
    assert.equal(explicitEndingFalse.updateChoicePoint, false);
    assert.equal(explicitEndingFalse.updateIsEnding, true);
    assert.equal(explicitEndingFalse.isEnding, false);

    // Explicit clearChoicePoint: true allows clearing
    const explicitClear = resolveEpisodeOptionalFieldUpdates(
      { clearChoicePoint: true, updateIsEnding: true, isEnding: false },
      true
    );
    assert.equal(explicitClear.updateChoicePoint, true);
    assert.equal(explicitClear.updateIsEnding, true);
  });

  it('returns HTTP 400 on missing restore-version revision and HTTP 409 on stale conflict via handleStorageRequest', async () => {
    const origFetch = globalThis.fetch;
    const mockEnv = {
      SUPABASE_URL: 'https://mock.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'mock-service-key',
      STORAGE_ENDPOINT: 'https://s3.us-west-004.backblazeb2.com',
      STORAGE_BUCKET: 'mock-bucket',
      STORAGE_ACCESS_KEY: 'mock-key',
      STORAGE_SECRET_KEY: 'mock-secret',
    };
    const cors = { 'Access-Control-Allow-Origin': '*' };

    const mockAuth = {
      id: UID_CREATOR_A,
      email: 'a@dhruvtales.test',
    };

    try {
      globalThis.fetch = async (input) => {
        const url = String(input);
        if (url.includes('/auth/v1/user')) {
          return new Response(JSON.stringify(mockAuth), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/rest/v1/profiles')) {
          return new Response(
            JSON.stringify([{ id: UID_CREATOR_A, role: 'creator', email: 'a@dhruvtales.test', banned: false, is_disabled: false }]),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/rest/v1/stories')) {
          return new Response(
            JSON.stringify([{ id: 'story-a', creator_owner_uid: UID_CREATOR_A, is_deleted: false }]),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/rest/v1/storage_objects')) {
          return new Response(
            JSON.stringify([
              {
                id: '55555555-5555-4555-8555-555555555555',
                object_path: 'Dhruv-Tales/creator_a/story-a/ep-1/audio/ep-v1.mp3',
                story_id: 'story-a',
                episode_id: 'ep-1',
                owner_uid: UID_CREATOR_A,
                category: 'audio',
                status: 'superseded',
                version: 1,
                size_bytes: 1024,
              },
            ]),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/rest/v1/rpc/commit_episode_media_selection')) {
          return new Response(
            JSON.stringify({
              message:
                "DT_CONFLICT:stale_media_revision:This episode's media has changed since you opened this confirmation. Review the latest version before applying your selection.",
            }),
            { status: 409, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      };

      const missingRevUrl = new URL('https://app.example.com/api/storage/restore-version');
      const missingRev = await handleStorageApiRequest(
        'restore-version',
        new Request(missingRevUrl.toString(), {
          method: 'POST',
          headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
          body: JSON.stringify({ storageObjectId: '55555555-5555-4555-8555-555555555555' }),
        }),
        missingRevUrl,
        mockEnv,
        cors
      );
      assert.equal(missingRev.status, 400);

      const badRevUrl = new URL('https://app.example.com/api/storage/restore-version');
      const badRev = await handleStorageApiRequest(
        'restore-version',
        new Request(badRevUrl.toString(), {
          method: 'POST',
          headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
          body: JSON.stringify({ storageObjectId: '55555555-5555-4555-8555-555555555555', expectedRevision: -1 }),
        }),
        badRevUrl,
        mockEnv,
        cors
      );
      assert.equal(badRev.status, 400);

      const staleCommitUrl = new URL('https://app.example.com/api/storage/commit-episode-media');
      const staleCommit = await handleStorageApiRequest(
        'commit-episode-media',
        new Request(staleCommitUrl.toString(), {
          method: 'POST',
          headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
          body: JSON.stringify({
            storyId: 'story-a',
            episodeId: 'ep-1',
            audioObjectPath: 'Dhruv-Tales/creator_12345678901/story-a_abcd1234/ep-1/audio/ep-1-v3.mp3',
            expectedAudioRevision: 0,
          }),
        }),
        staleCommitUrl,
        mockEnv,
        cors
      );
      assert.equal(staleCommit.status, 409);
      const staleJson = (await staleCommit.json()) as { code?: string; error?: string };
      assert.equal(staleJson.code, 'stale_media_revision');
      assert.match(staleJson.error || '', /changed since you opened this confirmation/i);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('maintains strict Node.js / Cloudflare Workers parity for Phase 3.6 revision and PATCH helpers', () => {
    const nodeCms = fs.readFileSync(path.join(ROOT, 'api/_handlers/admin-cms.ts'), 'utf8');
    const edgeCms = fs.readFileSync(path.join(ROOT, 'api/_lib/universalEdgeHandler.ts'), 'utf8');
    assert.ok(nodeCms.includes('parseStrictNonNegativeRevision'));
    assert.ok(edgeCms.includes('parseStrictNonNegativeRevision'));
    assert.ok(nodeCms.includes('updateChoicePoint'));
    assert.ok(edgeCms.includes('updateChoicePoint'));
    assert.ok(nodeCms.includes('updateIsEnding'));
    assert.ok(edgeCms.includes('updateIsEnding'));
  });
});
