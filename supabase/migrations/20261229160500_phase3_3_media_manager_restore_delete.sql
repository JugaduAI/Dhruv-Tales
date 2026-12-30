-- =============================================================================
-- Dhruv Tales — Phase 3.3 (Corrected for Phase 3.4 Data Integrity):
-- Creator Media Manager, Version History, Staged Saves, Safe Restore,
-- Manual Versioned Deletion, Authoritative Ownership & DB-Side Analytics
-- Migration: 20261229160500_phase3_3_media_manager_restore_delete.sql
--
-- IMPORTANT STATUS NOTE:
--   This file replaces the unexecuted Phase 3.3 migration directly so only a
--   single migration runs against the live Phase 3.2 schema.
--   Do NOT execute automatically against production.
--
-- COMPATIBILITY:
--   - Idempotent and safe to execute directly on the Phase 3.2 schema.
--   - Fully compatible with the live Phase 3.2 backend during the migration-
--     before-deployment window: 14-argument confirm_storage_object_upload(...)
--     calls continue working unchanged (p_stage_only defaults to false).
--
-- PERMANENT RETENTION GUARANTEE:
--   Valid retained active, archived (superseded), and staged media objects are
--   NEVER deleted automatically by age, replacement, inactivity, cancel, or usage.
--   Deletion ONLY occurs through explicit manual confirmation calling
--   begin_media_deletion_operation -> Backblaze exact-key versioned delete +
--   verify -> finalize_media_deletion_operation.
--
-- ZERO CREATOR QUOTAS:
--   Analytics RPCs report strictly actual measured usage. No quotas, limits,
--   remaining space, percentage bars, or upgrade fields exist.
--
-- Security:
--   - All RPCs are SECURITY DEFINER with fixed search_path = public, pg_temp.
--   - All tables and functions are explicitly schema-qualified.
--   - Zero dynamic SQL (EXECUTE).
--   - Execution revoked from PUBLIC, anon, authenticated; granted strictly to
--     service_role (trusted backend runtime).
--   - RLS enabled on media_deletion_operations (admin read-all, creator
--     read-own, writes strictly service_role).
--
-- Rollback script:
--   supabase/rollback/20261229160500_phase3_3_media_manager_restore_delete_rollback.sql
-- =============================================================================

-- 1. Additive columns on public.storage_objects
do $$
begin
  if exists (
    select 1
    from information_schema.tables
    where table_schema = 'public'
      and table_name = 'storage_objects'
  ) then
    alter table public.storage_objects
      add column if not exists duration_sec integer,
      add column if not exists original_file_name text,
      add column if not exists activated_at timestamptz,
      add column if not exists last_restored_at timestamptz,
      add column if not exists last_restored_by_uid uuid references auth.users(id) on delete set null,
      add column if not exists deleted_at timestamptz,
      add column if not exists deleted_by_uid uuid references auth.users(id) on delete set null,
      add column if not exists deletion_error text,
      add column if not exists deletion_attempts integer not null default 0,
      add column if not exists uploaded_by_uid uuid references auth.users(id) on delete set null,
      add column if not exists needs_reconciliation boolean not null default false,
      add column if not exists reconciliation_note text;

    -- Expand status CHECK to support 'staged' (pending-save replacements) and
    -- durable manual deletion states while keeping all Phase 3.2 statuses valid.
    alter table public.storage_objects
      drop constraint if exists storage_objects_status_check;
    alter table public.storage_objects
      add constraint storage_objects_status_check
      check (status in ('active', 'superseded', 'staged', 'pending_delete', 'delete_failed', 'deleted', 'migrated'));

    alter table public.storage_objects
      drop constraint if exists storage_objects_duration_sec_check;
    alter table public.storage_objects
      add constraint storage_objects_duration_sec_check
      check (duration_sec is null or duration_sec >= 0);

    alter table public.storage_objects
      drop constraint if exists storage_objects_deletion_attempts_check;
    alter table public.storage_objects
      add constraint storage_objects_deletion_attempts_check
      check (deletion_attempts >= 0);
  end if;
end $$;

-- 2. Additive per-format duration & media revision columns on public.episodes (backward compatible)
do $$
begin
  if exists (
    select 1
    from information_schema.tables
    where table_schema = 'public'
      and table_name = 'episodes'
  ) then
    alter table public.episodes
      add column if not exists audio_duration_sec integer,
      add column if not exists video_duration_sec integer,
      add column if not exists audio_media_revision integer not null default 0,
      add column if not exists video_media_revision integer not null default 0;

    alter table public.episodes
      drop constraint if exists episodes_audio_duration_sec_check;
    alter table public.episodes
      add constraint episodes_audio_duration_sec_check
      check (audio_duration_sec is null or audio_duration_sec >= 0);

    alter table public.episodes
      drop constraint if exists episodes_video_duration_sec_check;
    alter table public.episodes
      add constraint episodes_video_duration_sec_check
      check (video_duration_sec is null or video_duration_sec >= 0);

    alter table public.episodes
      drop constraint if exists episodes_audio_media_revision_check;
    alter table public.episodes
      add constraint episodes_audio_media_revision_check
      check (audio_media_revision >= 0);

    alter table public.episodes
      drop constraint if exists episodes_video_media_revision_check;
    alter table public.episodes
      add constraint episodes_video_media_revision_check
      check (video_media_revision >= 0);
  end if;
end $$;

-- 3. Durable, idempotent manual deletion operations tracking table
create table if not exists public.media_deletion_operations (
  id uuid primary key default gen_random_uuid(),
  storage_object_id uuid references public.storage_objects(id) on delete set null,
  object_path text not null,
  story_id text not null,
  episode_id text,
  owner_uid uuid references auth.users(id) on delete set null,
  requested_by_uid uuid references auth.users(id) on delete set null,
  category text not null check (category in ('audio', 'video', 'thumbnail')),
  version integer not null default 1 check (version >= 1),
  size_bytes bigint not null default 0 check (size_bytes >= 0),
  status text not null default 'pending'
    check (status in ('pending', 'storage_deleted', 'completed', 'failed', 'cancelled')),
  versions_found integer not null default 0 check (versions_found >= 0),
  versions_deleted integer not null default 0 check (versions_deleted >= 0),
  delete_markers_removed integer not null default 0 check (delete_markers_removed >= 0),
  b2_verified_removed boolean not null default false,
  cdn_purge_status text not null default 'not_attempted',
  error_message text,
  attempts integer not null default 0 check (attempts >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz
);

-- 4. Performance indexes for Media Manager, pagination, analytics & reconciliation
create index if not exists idx_storage_objects_owner_status
  on public.storage_objects (owner_uid, status);

create index if not exists idx_storage_objects_story_ep_cat_ver
  on public.storage_objects (story_id, episode_id, category, version desc);

create index if not exists idx_storage_objects_status_updated
  on public.storage_objects (status, updated_at desc);

create index if not exists idx_storage_objects_object_path_analytics
  on public.storage_objects (object_path, status, updated_at desc);

create index if not exists idx_storage_objects_needs_reconciliation
  on public.storage_objects (story_id, updated_at desc)
  where needs_reconciliation = true;

create index if not exists idx_storage_objects_staged_story
  on public.storage_objects (story_id, updated_at desc)
  where status = 'staged';

create index if not exists idx_media_del_ops_status_updated
  on public.media_deletion_operations (status, updated_at desc);

create index if not exists idx_media_del_ops_object_id
  on public.media_deletion_operations (storage_object_id);

create index if not exists idx_media_del_ops_owner_created
  on public.media_deletion_operations (owner_uid, created_at desc);

-- 5. RLS for media_deletion_operations (admin read all, owner read own, writes service_role only)
alter table public.media_deletion_operations enable row level security;

drop policy if exists "media_deletion_ops_admin_or_owner_select" on public.media_deletion_operations;
create policy "media_deletion_ops_admin_or_owner_select"
  on public.media_deletion_operations for select
  using (
    owner_uid = auth.uid()
    or requested_by_uid = auth.uid()
    or exists (select 1 from public.profiles p where p.id = auth.uid() and p.role = 'admin')
  );

revoke all on table public.media_deletion_operations from public, anon, authenticated;
grant select on table public.media_deletion_operations to authenticated;
grant all on table public.media_deletion_operations to service_role;

-- 6. Safe, idempotent reconciliation RPC (reconciles authoritative ownership &
--    unambiguous exact-path NULL episode links; flags ambiguous/unmatched rows).
--    NEVER guesses by filename or episode_number.
create or replace function public.reconcile_storage_object_associations()
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uploader_backfilled integer := 0;
  v_owner_aligned integer := 0;
  v_ep_linked integer := 0;
  v_flagged_ambiguous integer := 0;
  v_flagged_unlinked integer := 0;
  v_row record;
  v_match_count integer;
  v_matched_ep_id text;
  v_now timestamptz := pg_catalog.now();
begin
  -- Preserve historical uploader identity before aligning owner_uid
  update public.storage_objects so
  set uploaded_by_uid = so.owner_uid
  where so.uploaded_by_uid is null
    and so.owner_uid is not null;
  get diagnostics v_uploader_backfilled = row_count;

  -- Align owner_uid to authoritative stories.creator_owner_uid where story exists
  update public.storage_objects so
  set owner_uid = s.creator_owner_uid,
      updated_at = v_now
  from public.stories s
  where s.id = so.story_id
    and s.creator_owner_uid is not null
    and so.owner_uid is distinct from s.creator_owner_uid;
  get diagnostics v_owner_aligned = row_count;

  -- Reconcile NULL episode_id strictly via exact object_path matches on episodes
  -- within the same story. Exclude demo/trailer/cover slots.
  for v_row in
    select so.id, so.story_id, so.object_path, so.category, so.status
    from public.storage_objects so
    where so.episode_id is null
      and so.status in ('active', 'superseded')
      and so.category in ('audio', 'video')
      and pg_catalog.strpos(pg_catalog.lower(so.object_path), '/demo/') = 0
      and pg_catalog.strpos(pg_catalog.lower(so.object_path), '/cover/') = 0
      and pg_catalog.strpos(pg_catalog.lower(so.object_path), '/trailer/') = 0
      and pg_catalog.strpos(pg_catalog.lower(so.object_path), '_trailer/') = 0
    for update
  loop
    select count(*), min(e.id)
      into v_match_count, v_matched_ep_id
    from public.episodes e
    where e.story_id = v_row.story_id
      and (
        (v_row.category = 'audio' and (
          coalesce(e.audio_ref->>'id', '') = v_row.object_path
          or coalesce(e.media_ref->>'id', '') = v_row.object_path
        ))
        or (v_row.category = 'video' and (
          coalesce(e.video_media_ref->>'id', '') = v_row.object_path
          or coalesce(e.media_ref->>'id', '') = v_row.object_path
        ))
      );

    if v_match_count = 1 and v_matched_ep_id is not null then
      update public.storage_objects so
      set episode_id = v_matched_ep_id,
          needs_reconciliation = false,
          reconciliation_note = null,
          updated_at = v_now
      where so.id = v_row.id;
      v_ep_linked := v_ep_linked + 1;
    elsif v_match_count > 1 then
      update public.storage_objects so
      set needs_reconciliation = true,
          reconciliation_note = pg_catalog.format(
            'Ambiguous association: exact object path matches %s episodes in this story.',
            v_match_count
          ),
          updated_at = v_now
      where so.id = v_row.id;
      v_flagged_ambiguous := v_flagged_ambiguous + 1;
    else
      update public.storage_objects so
      set needs_reconciliation = true,
          reconciliation_note = 'Unlinked upload: no episode ID recorded and not currently referenced by an episode.',
          updated_at = v_now
      where so.id = v_row.id;
      v_flagged_unlinked := v_flagged_unlinked + 1;
    end if;
  end loop;

  return jsonb_build_object(
    'ok', true,
    'uploaderBackfilled', v_uploader_backfilled,
    'ownerAligned', v_owner_aligned,
    'episodesLinked', v_ep_linked,
    'flaggedAmbiguous', v_flagged_ambiguous,
    'flaggedUnlinked', v_flagged_unlinked
  );
end;
$$;

revoke all on function public.reconcile_storage_object_associations() from public, anon, authenticated;
grant execute on function public.reconcile_storage_object_associations() to service_role;

-- Run safe idempotent reconciliation once during migration for existing Phase 3.2 data
do $$
begin
  if exists (
    select 1 from information_schema.tables
    where table_schema = 'public' and table_name = 'storage_objects'
  ) and exists (
    select 1 from information_schema.tables
    where table_schema = 'public' and table_name = 'stories'
  ) and exists (
    select 1 from information_schema.tables
    where table_schema = 'public' and table_name = 'episodes'
  ) then
    perform public.reconcile_storage_object_associations();
  end if;
end $$;

-- 7. Upgrade confirm_storage_object_upload to preserve Phase 3.2 14-arg compat PLUS:
--    (a) optional p_duration_sec & p_original_file_name metadata,
--    (b) optional p_stage_only (when true, replacement uploads are stored as
--        'staged' without demoting active media until explicit episode Save!),
--    (c) optional p_uploaded_by_uid (preserves actor separately from authoritative
--        owner_uid derived from stories.creator_owner_uid),
--    (d) restore-epoch protection via last_restored_at.
drop function if exists public.confirm_storage_object_upload(
  text, text, text, uuid, text, text, text, bigint, text, text, integer, text, timestamptz, boolean
);
drop function if exists public.confirm_storage_object_upload(
  text, text, text, uuid, text, text, text, bigint, text, text, integer, text, timestamptz, boolean, integer, text
);
drop function if exists public.confirm_storage_object_upload(
  text, text, text, uuid, text, text, text, bigint, text, text, integer, text, timestamptz, boolean, integer, text, boolean, uuid
);

create or replace function public.confirm_storage_object_upload(
  p_object_path text,
  p_story_id text,
  p_episode_id text default null,
  p_owner_uid uuid default null,
  p_provider text default 'backblaze',
  p_category text default 'audio',
  p_mime_type text default 'application/octet-stream',
  p_size_bytes bigint default 0,
  p_etag text default null,
  p_sha256 text default null,
  p_version integer default 1,
  p_slot_prefix text default '',
  p_issued_at timestamptz default now(),
  p_sync_media_ref boolean default false,
  p_duration_sec integer default null,
  p_original_file_name text default null,
  p_stage_only boolean default false,
  p_uploaded_by_uid uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_object_path text := pg_catalog.btrim(coalesce(p_object_path, ''));
  v_story_id text := pg_catalog.btrim(coalesce(p_story_id, ''));
  v_episode_id text := nullif(pg_catalog.btrim(coalesce(p_episode_id, '')), '');
  v_provider text := coalesce(nullif(pg_catalog.btrim(coalesce(p_provider, '')), ''), 'backblaze');
  v_category text := pg_catalog.lower(pg_catalog.btrim(coalesce(p_category, '')));
  v_mime_type text := coalesce(nullif(pg_catalog.btrim(coalesce(p_mime_type, '')), ''), 'application/octet-stream');
  v_size_bytes bigint := coalesce(p_size_bytes, 0);
  v_version integer := coalesce(p_version, 1);
  v_issued_at timestamptz := coalesce(p_issued_at, pg_catalog.now());
  v_duration_sec integer := case
    when p_duration_sec is not null and p_duration_sec > 0 and p_duration_sec <= 86400 then p_duration_sec
    else null
  end;
  v_original_file_name text := nullif(pg_catalog.left(pg_catalog.btrim(coalesce(p_original_file_name, '')), 200), '');
  v_stage_only boolean := coalesce(p_stage_only, false) and not coalesce(p_sync_media_ref, false);
  v_story_owner_uid uuid;
  v_owner_uid uuid;
  v_uploaded_by_uid uuid;
  v_slot_prefix text;
  v_requested_prefix text := pg_catalog.btrim(coalesce(p_slot_prefix, ''));
  v_like_prefix text;
  v_lock_key bigint;
  v_existing public.storage_objects%rowtype;
  v_active record;
  v_active_ts timestamptz;
  v_newest_active_path text := null;
  v_newest_active_ver integer := 0;
  v_newest_active_ts timestamptz := null;
  v_has_newer boolean := false;
  v_superseded_count integer := 0;
  v_media_ref_synced boolean := false;
  v_ep_story_id text;
  v_ep_deleted boolean;
  v_media_ref jsonb;
  v_is_demo_slot boolean := false;
  v_audio_media_rev integer := null;
  v_video_media_rev integer := null;
  v_now timestamptz := pg_catalog.now();
begin
  if v_object_path = ''
     or pg_catalog.char_length(v_object_path) > 1024
     or pg_catalog.strpos(v_object_path, 'Dhruv-Tales/') <> 1
     or pg_catalog.strpos(v_object_path, '..') > 0
     or pg_catalog.strpos(v_object_path, '?') > 0
     or pg_catalog.strpos(v_object_path, '#') > 0
     or pg_catalog.strpos(v_object_path, E'\\') > 0
  then
    raise exception 'DT_INVALID:invalid_object_path:Invalid relative media object path.';
  end if;

  if v_story_id = '' or pg_catalog.char_length(v_story_id) > 160 then
    raise exception 'DT_INVALID:invalid_story_id:Valid storyId is required.';
  end if;

  if v_category not in ('audio', 'video', 'thumbnail') then
    raise exception 'DT_INVALID:invalid_category:Category must be audio, video, or thumbnail.';
  end if;

  if v_size_bytes < 0 then
    raise exception 'DT_INVALID:invalid_size_bytes:sizeBytes must be non-negative.';
  end if;

  if v_version < 1 then
    raise exception 'DT_INVALID:invalid_version:version must be at least 1.';
  end if;

  v_slot_prefix := pg_catalog.regexp_replace(v_object_path, '[^/]+$', '');
  if v_slot_prefix = ''
     or v_slot_prefix = v_object_path
     or pg_catalog.right(v_slot_prefix, 1) <> '/'
     or pg_catalog.strpos(v_slot_prefix, 'Dhruv-Tales/') <> 1
  then
    raise exception 'DT_INVALID:invalid_slot_prefix:Unable to determine valid slot directory.';
  end if;

  if v_requested_prefix <> '' and v_requested_prefix <> v_slot_prefix then
    raise exception 'DT_INVALID:slot_prefix_mismatch:Requested slot prefix does not match object path directory.';
  end if;

  -- Derive authoritative owner strictly from parent story
  select s.creator_owner_uid
    into v_story_owner_uid
  from public.stories s
  where s.id = v_story_id;

  if not found then
    raise exception 'DT_NOT_FOUND:story_not_found:Story does not exist.';
  end if;

  v_owner_uid := coalesce(v_story_owner_uid, p_owner_uid);
  v_uploaded_by_uid := coalesce(p_uploaded_by_uid, p_owner_uid);

  if v_episode_id is not null then
    select e.story_id, e.is_deleted
      into v_ep_story_id, v_ep_deleted
    from public.episodes e
    where e.id = v_episode_id;

    if found then
      if v_ep_story_id is distinct from v_story_id then
        raise exception 'DT_CONFLICT:episode_story_mismatch:Episode does not belong to the specified story.';
      end if;
      if p_sync_media_ref and coalesce(v_ep_deleted, false) then
        raise exception 'DT_NOT_FOUND:episode_not_found:Cannot update media reference for a deleted episode.';
      end if;
    elsif p_sync_media_ref then
      raise exception 'DT_NOT_FOUND:episode_not_found:Episode does not exist for media reference update.';
    end if;
  elsif p_sync_media_ref then
    raise exception 'DT_INVALID:missing_episode_id:episodeId is required when syncMediaRef is enabled.';
  end if;

  v_like_prefix :=
    pg_catalog.replace(
      pg_catalog.replace(
        pg_catalog.replace(v_slot_prefix, E'\\', E'\\\\'),
        '%', E'\\%'
      ),
      '_', E'\\_'
    ) || '%';

  -- Shared transaction lock across upload confirm, commit selection, restore, and manual delete
  v_lock_key := pg_catalog.hashtextextended('dt_media_slot:' || v_slot_prefix, 0);
  perform pg_catalog.pg_advisory_xact_lock(v_lock_key);

  select *
    into v_existing
  from public.storage_objects so
  where so.object_path = v_object_path
  for update;

  if found then
    if v_existing.story_id is distinct from v_story_id then
      raise exception 'DT_CONFLICT:object_story_mismatch:Object path is already registered to a different story.';
    end if;

    if v_existing.status = 'active' then
      return jsonb_build_object(
        'ok', true,
        'outcome', 'already_active',
        'idempotent', true,
        'objectPath', v_object_path,
        'activeObjectPath', v_object_path,
        'version', v_existing.version,
        'status', 'active',
        'ownerUid', v_existing.owner_uid,
        'uploadedByUid', v_existing.uploaded_by_uid,
        'supersededCount', 0,
        'mediaRefSynced', false
      );
    end if;

    if v_existing.status = 'staged' then
      return jsonb_build_object(
        'ok', true,
        'outcome', 'staged',
        'idempotent', true,
        'objectPath', v_object_path,
        'activeObjectPath', null,
        'version', v_existing.version,
        'status', 'staged',
        'ownerUid', v_existing.owner_uid,
        'uploadedByUid', v_existing.uploaded_by_uid,
        'supersededCount', 0,
        'mediaRefSynced', false
      );
    end if;

    if v_existing.status = 'superseded' then
      select so.object_path
        into v_newest_active_path
      from public.storage_objects so
      where so.object_path like v_like_prefix escape E'\\'
        and pg_catalog.strpos(so.object_path, v_slot_prefix) = 1
        and pg_catalog.strpos(pg_catalog.substr(so.object_path, pg_catalog.char_length(v_slot_prefix) + 1), '/') = 0
        and so.status = 'active'
      order by coalesce(so.last_restored_at, to_timestamp(0)) desc,
               so.version desc,
               coalesce(so.created_at, so.updated_at) desc,
               so.object_path desc
      limit 1;

      return jsonb_build_object(
        'ok', true,
        'outcome', 'stale_superseded',
        'idempotent', true,
        'objectPath', v_object_path,
        'activeObjectPath', v_newest_active_path,
        'version', v_existing.version,
        'status', 'superseded',
        'ownerUid', v_existing.owner_uid,
        'uploadedByUid', v_existing.uploaded_by_uid,
        'supersededCount', 0,
        'mediaRefSynced', false
      );
    end if;

    raise exception 'DT_CONFLICT:object_status_conflict:Object path already exists with non-confirmable status (%).', v_existing.status;
  end if;

  -- Staged mode: persist replacement as 'staged' WITHOUT demoting active media
  -- or modifying episode references. Explicit Save calls commit_episode_media_selection.
  if v_stage_only then
    select so.object_path
      into v_newest_active_path
    from public.storage_objects so
    where so.object_path like v_like_prefix escape E'\\'
      and pg_catalog.strpos(so.object_path, v_slot_prefix) = 1
      and pg_catalog.strpos(pg_catalog.substr(so.object_path, pg_catalog.char_length(v_slot_prefix) + 1), '/') = 0
      and so.status = 'active'
    order by coalesce(so.last_restored_at, to_timestamp(0)) desc,
             so.version desc,
             coalesce(so.created_at, so.updated_at) desc,
             so.object_path desc
    limit 1;

    insert into public.storage_objects (
      object_path, story_id, episode_id, owner_uid, uploaded_by_uid, provider, category,
      mime_type, size_bytes, etag, sha256, version, status,
      duration_sec, original_file_name, created_at, updated_at
    )
    values (
      v_object_path, v_story_id, v_episode_id, v_owner_uid, v_uploaded_by_uid, v_provider, v_category,
      v_mime_type, v_size_bytes, p_etag, p_sha256, v_version, 'staged',
      v_duration_sec, v_original_file_name, v_issued_at, v_now
    );

    return jsonb_build_object(
      'ok', true,
      'outcome', 'staged',
      'idempotent', false,
      'objectPath', v_object_path,
      'activeObjectPath', v_newest_active_path,
      'version', v_version,
      'status', 'staged',
      'ownerUid', v_owner_uid,
      'uploadedByUid', v_uploaded_by_uid,
      'supersededCount', 0,
      'mediaRefSynced', false
    );
  end if;

  -- Direct active confirmation mode (used by Phase 3.2 14-arg compat, covers,
  -- trailers, demos, and explicit syncMediaRef = true workflows).
  for v_active in
    select so.object_path, so.version, so.created_at, so.updated_at, so.last_restored_at
    from public.storage_objects so
    where so.object_path like v_like_prefix escape E'\\'
      and pg_catalog.strpos(so.object_path, v_slot_prefix) = 1
      and pg_catalog.strpos(pg_catalog.substr(so.object_path, pg_catalog.char_length(v_slot_prefix) + 1), '/') = 0
      and so.status = 'active'
    for update
  loop
    v_active_ts := coalesce(v_active.created_at, v_active.updated_at, to_timestamp(0));

    if v_newest_active_path is null
       or (v_active.last_restored_at is not null and (v_newest_active_ts is null or v_active.last_restored_at > v_newest_active_ts))
       or v_active.version > v_newest_active_ver
       or (v_active.version = v_newest_active_ver and v_active_ts > v_newest_active_ts)
       or (v_active.version = v_newest_active_ver and v_active_ts = v_newest_active_ts and v_active.object_path > v_newest_active_path)
    then
      v_newest_active_path := v_active.object_path;
      v_newest_active_ver := v_active.version;
      v_newest_active_ts := coalesce(v_active.last_restored_at, v_active_ts);
    end if;

    -- Restore-epoch protection: delayed older uploads issued BEFORE T_restore
    -- stay safely superseded even if their allocated version number is higher.
    if v_active.object_path <> v_object_path and (
         (v_active.last_restored_at is not null and v_issued_at < v_active.last_restored_at)
         or (
           v_active.last_restored_at is null and (
             v_version < v_active.version
             or (v_version = v_active.version and v_issued_at < v_active_ts)
             or (v_version = v_active.version and v_issued_at = v_active_ts and v_object_path < v_active.object_path)
           )
         )
       )
    then
      v_has_newer := true;
    end if;
  end loop;

  if v_has_newer then
    insert into public.storage_objects (
      object_path, story_id, episode_id, owner_uid, uploaded_by_uid, provider, category,
      mime_type, size_bytes, etag, sha256, version, status,
      duration_sec, original_file_name, created_at, updated_at
    )
    values (
      v_object_path, v_story_id, v_episode_id, v_owner_uid, v_uploaded_by_uid, v_provider, v_category,
      v_mime_type, v_size_bytes, p_etag, p_sha256, v_version, 'superseded',
      v_duration_sec, v_original_file_name, v_issued_at, v_now
    );

    return jsonb_build_object(
      'ok', true,
      'outcome', 'stale_superseded',
      'idempotent', false,
      'objectPath', v_object_path,
      'activeObjectPath', v_newest_active_path,
      'version', v_version,
      'status', 'superseded',
      'ownerUid', v_owner_uid,
      'uploadedByUid', v_uploaded_by_uid,
      'supersededCount', 0,
      'mediaRefSynced', false
    );
  end if;

  insert into public.storage_objects (
    object_path, story_id, episode_id, owner_uid, uploaded_by_uid, provider, category,
    mime_type, size_bytes, etag, sha256, version, status,
    duration_sec, original_file_name, activated_at, created_at, updated_at
  )
  values (
    v_object_path, v_story_id, v_episode_id, v_owner_uid, v_uploaded_by_uid, v_provider, v_category,
    v_mime_type, v_size_bytes, p_etag, p_sha256, v_version, 'active',
    v_duration_sec, v_original_file_name, v_now, v_issued_at, v_now
  );

  update public.storage_objects so
  set status = 'superseded',
      updated_at = v_now
  where so.object_path like v_like_prefix escape E'\\'
    and pg_catalog.strpos(so.object_path, v_slot_prefix) = 1
    and pg_catalog.strpos(pg_catalog.substr(so.object_path, pg_catalog.char_length(v_slot_prefix) + 1), '/') = 0
    and so.object_path <> v_object_path
    and so.status = 'active';

  get diagnostics v_superseded_count = row_count;

  v_is_demo_slot := pg_catalog.strpos(pg_catalog.lower(v_slot_prefix), '/demo/') > 0;
  if p_sync_media_ref and not v_is_demo_slot and v_category in ('audio', 'video') then
    v_media_ref := jsonb_build_object(
      'provider', 's3',
      'id', v_object_path,
      'type', v_category
    );

    if v_category = 'audio' then
      update public.episodes e
      set audio_ref = v_media_ref,
          media_ref = v_media_ref,
          audio_duration_sec = v_duration_sec,
          duration_sec = coalesce(v_duration_sec, e.duration_sec),
          audio_media_revision = e.audio_media_revision + 1,
          updated_at = v_now
      where e.id = v_episode_id
        and e.story_id = v_story_id
        and coalesce(e.is_deleted, false) = false
      returning e.audio_media_revision, e.video_media_revision
        into v_audio_media_rev, v_video_media_rev;
      v_media_ref_synced := found;
    elsif v_category = 'video' then
      update public.episodes e
      set video_media_ref = v_media_ref,
          video_duration_sec = v_duration_sec,
          duration_sec = case
            when v_duration_sec is not null and e.audio_duration_sec is null then v_duration_sec
            else e.duration_sec
          end,
          video_media_revision = e.video_media_revision + 1,
          updated_at = v_now
      where e.id = v_episode_id
        and e.story_id = v_story_id
        and coalesce(e.is_deleted, false) = false
      returning e.audio_media_revision, e.video_media_revision
        into v_audio_media_rev, v_video_media_rev;
      v_media_ref_synced := found;
    end if;

    if not v_media_ref_synced then
      raise exception 'DT_NOT_FOUND:episode_not_found:Failed to update episode media reference atomically.';
    end if;
  end if;

  return jsonb_build_object(
    'ok', true,
    'outcome', 'confirmed',
    'idempotent', false,
    'objectPath', v_object_path,
    'activeObjectPath', v_object_path,
    'version', v_version,
    'status', 'active',
    'ownerUid', v_owner_uid,
    'uploadedByUid', v_uploaded_by_uid,
    'supersededCount', v_superseded_count,
    'mediaRefSynced', v_media_ref_synced,
    'audioMediaRevision', v_audio_media_rev,
    'videoMediaRevision', v_video_media_rev
  );
end;
$$;

revoke all on function public.confirm_storage_object_upload(
  text, text, text, uuid, text, text, text, bigint, text, text, integer, text, timestamptz, boolean, integer, text, boolean, uuid
) from public, anon, authenticated;

grant execute on function public.confirm_storage_object_upload(
  text, text, text, uuid, text, text, text, bigint, text, text, integer, text, timestamptz, boolean, integer, text, boolean, uuid
) to service_role;

-- 8. Atomic RPC: Commit episode media selection on explicit Creator/Admin Save.
--    Links episode_id for newly created episodes' pre-uploaded files, activates
--    selected 'staged' files, supersedes previous active strictly in the same
--    slot, enforces optimistic concurrency revisions/paths, rejects superseded/
--    deleted/pending_delete/delete_failed/needs_reconciliation files on normal
--    Save (archived files must use Restore), aligns authoritative owner_uid, and
--    updates episode refs, revisions & independent durations in ONE transaction.
drop function if exists public.commit_episode_media_selection(
  text, text, uuid, text, boolean, text, text, integer, integer, integer
);

drop function if exists public.commit_episode_media_selection(
  text, text, uuid, text, boolean, text, text, integer, integer, integer, integer, integer, text, text
);

create or replace function public.commit_episode_media_selection(
  p_story_id text,
  p_episode_id text,
  p_actor_uid uuid,
  p_actor_email text default '',
  p_actor_is_admin boolean default false,
  p_audio_object_path text default null,
  p_video_object_path text default null,
  p_audio_duration_sec integer default null,
  p_video_duration_sec integer default null,
  p_episode_duration_sec integer default null,
  p_expected_audio_revision integer default null,
  p_expected_video_revision integer default null,
  p_expected_audio_path text default null,
  p_expected_video_path text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_story_id text := pg_catalog.btrim(coalesce(p_story_id, ''));
  v_episode_id text := pg_catalog.btrim(coalesce(p_episode_id, ''));
  v_audio_path text := nullif(pg_catalog.btrim(coalesce(p_audio_object_path, '')), '');
  v_video_path text := nullif(pg_catalog.btrim(coalesce(p_video_object_path, '')), '');
  v_audio_dur integer := case
    when p_audio_duration_sec is not null and p_audio_duration_sec > 0 and p_audio_duration_sec <= 86400 then p_audio_duration_sec
    else null
  end;
  v_video_dur integer := case
    when p_video_duration_sec is not null and p_video_duration_sec > 0 and p_video_duration_sec <= 86400 then p_video_duration_sec
    else null
  end;
  v_ep_dur integer := case
    when p_episode_duration_sec is not null and p_episode_duration_sec > 0 and p_episode_duration_sec <= 86400 then p_episode_duration_sec
    else null
  end;
  v_story_owner_uid uuid;
  v_ep public.episodes%rowtype;
  v_actor_banned boolean := false;
  v_actor_disabled boolean := false;
  v_paths text[] := array[]::text[];
  v_path text;
  v_expected_cat text;
  v_slot_prefix text;
  v_like_prefix text;
  v_lock_key bigint;
  v_obj public.storage_objects%rowtype;
  v_superseded_delta integer := 0;
  v_superseded_total integer := 0;
  v_linked_count integer := 0;
  v_ep_updated boolean := false;
  v_prev_audio_path text;
  v_prev_video_path text;
  v_next_audio_ref jsonb;
  v_next_media_ref jsonb;
  v_next_video_ref jsonb;
  v_next_audio_dur integer;
  v_next_video_dur integer;
  v_next_dur integer;
  v_resolved_audio_dur integer;
  v_resolved_video_dur integer;
  v_audio_changed boolean := false;
  v_video_changed boolean := false;
  v_next_audio_rev integer;
  v_next_video_rev integer;
  v_is_audio_managed boolean := false;
  v_is_video_managed boolean := false;
  v_now timestamptz := pg_catalog.now();
begin
  if v_story_id = '' or v_episode_id = '' or p_actor_uid is null then
    raise exception 'DT_INVALID:invalid_request:storyId, episodeId, and actorUid are required.';
  end if;

  select coalesce(p.banned, false), coalesce(p.is_disabled, false)
    into v_actor_banned, v_actor_disabled
  from public.profiles p
  where p.id = p_actor_uid;

  if v_actor_banned or v_actor_disabled then
    raise exception 'DT_FORBIDDEN:account_suspended:Suspended or disabled accounts cannot update episode media.';
  end if;

  select s.creator_owner_uid
    into v_story_owner_uid
  from public.stories s
  where s.id = v_story_id;

  if not found then
    raise exception 'DT_NOT_FOUND:story_not_found:Parent story not found.';
  end if;

  if not coalesce(p_actor_is_admin, false) and v_story_owner_uid is distinct from p_actor_uid then
    raise exception 'DT_FORBIDDEN:not_owner:You can only save media for stories you own.';
  end if;

  select *
    into v_ep
  from public.episodes e
  where e.id = v_episode_id
  for update;

  if not found or v_ep.story_id is distinct from v_story_id or coalesce(v_ep.is_deleted, false) then
    raise exception 'DT_NOT_FOUND:episode_not_found:Episode does not exist, belongs to another story, or is deleted.';
  end if;

  v_prev_audio_path := nullif(pg_catalog.btrim(coalesce(v_ep.audio_ref->>'id', '')), '');
  v_prev_video_path := nullif(pg_catalog.btrim(coalesce(v_ep.video_media_ref->>'id', '')), '');

  -- Reject negative/malformed expected revisions immediately (0 is valid).
  if p_expected_audio_revision is not null and p_expected_audio_revision < 0 then
    raise exception 'DT_INVALID:invalid_expected_revision:Expected audio revision must be a non-negative integer.';
  end if;
  if p_expected_video_revision is not null and p_expected_video_revision < 0 then
    raise exception 'DT_INVALID:invalid_expected_revision:Expected video revision must be a non-negative integer.';
  end if;

  v_is_audio_managed := v_audio_path is not null and pg_catalog.strpos(v_audio_path, 'Dhruv-Tales/') = 1;
  v_is_video_managed := v_video_path is not null and pg_catalog.strpos(v_video_path, 'Dhruv-Tales/') = 1;

  -- Optimistic concurrency validation (strictly prevents stale browser saves from overwriting newer media).
  -- Only validate a slot's expected revision when that slot is actually being managed by this request
  -- so independent audio-only / video-only commits never trigger spurious cross-slot conflicts.
  if v_is_audio_managed then
    if p_expected_audio_revision is not null and v_ep.audio_media_revision <> p_expected_audio_revision then
      raise exception 'DT_CONFLICT:stale_media_revision:This episode''s media has changed since you opened this confirmation. Review the latest version before applying your selection.';
    end if;
    if p_expected_audio_path is not null and coalesce(v_prev_audio_path, '') <> p_expected_audio_path then
      raise exception 'DT_CONFLICT:stale_media_revision:This episode''s media has changed since you opened this confirmation. Review the latest version before applying your selection.';
    end if;
  end if;
  if v_is_video_managed then
    if p_expected_video_revision is not null and v_ep.video_media_revision <> p_expected_video_revision then
      raise exception 'DT_CONFLICT:stale_media_revision:This episode''s media has changed since you opened this confirmation. Review the latest version before applying your selection.';
    end if;
    if p_expected_video_path is not null and coalesce(v_prev_video_path, '') <> p_expected_video_path then
      raise exception 'DT_CONFLICT:stale_media_revision:This episode''s media has changed since you opened this confirmation. Review the latest version before applying your selection.';
    end if;
  end if;

  -- Lock distinct slot directories in deterministic sorted order to avoid deadlocks
  if v_is_audio_managed then
    v_paths := array_append(v_paths, v_audio_path);
  end if;
  if v_is_video_managed and v_video_path is distinct from v_audio_path then
    v_paths := array_append(v_paths, v_video_path);
  end if;

  for v_path in
    select p_val
    from pg_catalog.unnest(v_paths) as t(p_val)
    order by p_val asc
  loop
    v_slot_prefix := pg_catalog.regexp_replace(v_path, '[^/]+$', '');
    if v_slot_prefix = '' or v_slot_prefix = v_path or pg_catalog.strpos(v_slot_prefix, 'Dhruv-Tales/') <> 1 then
      raise exception 'DT_INVALID:invalid_object_path:Invalid relative media object path.';
    end if;
    v_lock_key := pg_catalog.hashtextextended('dt_media_slot:' || v_slot_prefix, 0);
    perform pg_catalog.pg_advisory_xact_lock(v_lock_key);
  end loop;

  v_next_audio_ref := v_ep.audio_ref;
  v_next_media_ref := v_ep.media_ref;
  v_next_video_ref := v_ep.video_media_ref;
  v_next_audio_dur := v_ep.audio_duration_sec;
  v_next_video_dur := v_ep.video_duration_sec;
  v_next_dur := v_ep.duration_sec;
  v_next_audio_rev := v_ep.audio_media_revision;
  v_next_video_rev := v_ep.video_media_revision;

  -- Process each managed path (audio first, video second)
  foreach v_path in array v_paths loop
    v_expected_cat := case
      when v_is_audio_managed and v_path = v_audio_path then 'audio'
      else 'video'
    end;

    -- Special case: video-only episode mirrored into audio_ref
    if v_is_audio_managed and v_is_video_managed and v_audio_path = v_video_path then
      v_expected_cat := 'video';
    end if;

    v_slot_prefix := pg_catalog.regexp_replace(v_path, '[^/]+$', '');
    if pg_catalog.strpos(pg_catalog.lower(v_slot_prefix), '/demo/') > 0
       or pg_catalog.strpos(pg_catalog.lower(v_slot_prefix), '/cover/') > 0
       or pg_catalog.strpos(pg_catalog.lower(v_slot_prefix), '/trailer/') > 0
       or pg_catalog.strpos(pg_catalog.lower(v_slot_prefix), '_trailer/') > 0
    then
      raise exception 'DT_INVALID:invalid_slot_kind:Cannot attach demo, cover, or trailer media as an episode track.';
    end if;

    select *
      into v_obj
    from public.storage_objects so
    where so.object_path = v_path
    for update;

    if not found then
      raise exception 'DT_NOT_FOUND:object_not_found:Selected media file is not registered in storage_objects.';
    end if;

    if v_obj.status in ('pending_delete', 'deleted', 'delete_failed') then
      raise exception 'DT_CONFLICT:object_unavailable:Selected media file is deleted or unavailable and cannot be attached.';
    end if;

    if coalesce(v_obj.needs_reconciliation, false) then
      raise exception 'DT_CONFLICT:needs_reconciliation:Selected media file requires manual reconciliation before it can be attached.';
    end if;

    if v_obj.story_id is distinct from v_story_id then
      raise exception 'DT_CONFLICT:object_story_mismatch:Selected media file belongs to a different story.';
    end if;

    if v_obj.episode_id is not null and v_obj.episode_id is distinct from v_episode_id then
      raise exception 'DT_CONFLICT:object_episode_mismatch:Selected media file is already linked to a different episode.';
    end if;

    if v_obj.category is distinct from v_expected_cat
       and not (v_is_audio_managed and v_is_video_managed and v_audio_path = v_video_path)
    then
      raise exception 'DT_CONFLICT:category_mismatch:Selected media file type (%) does not match slot (%).', v_obj.category, v_expected_cat;
    end if;

    -- Archived (superseded) media MUST use the explicit Restore workflow — never normal Save
    if v_obj.status = 'superseded' then
      raise exception 'DT_CONFLICT:superseded_requires_restore:This media version is archived and cannot be saved directly. Use Restore in Media Manager to reactivate it.';
    end if;

    -- Phase 3.6: Require an explicit non-negative expected revision for every managed media
    -- mutation (activating staged media OR changing an episode's active media path).
    -- Idempotent retries and brand-new episode initial links (status='active', episode_id IS NULL,
    -- already referenced by this episode row) remain permitted without changing active media.
    if v_obj.status = 'staged' then
      if v_expected_cat = 'audio' and p_expected_audio_revision is null then
        raise exception 'DT_INVALID:missing_expected_revision:Expected audio revision is required to change episode audio.';
      end if;
      if v_expected_cat = 'video' and p_expected_video_revision is null then
        raise exception 'DT_INVALID:missing_expected_revision:Expected video revision is required to change episode video.';
      end if;
      if v_is_audio_managed and v_is_video_managed and v_audio_path = v_video_path then
        if p_expected_audio_revision is null or p_expected_video_revision is null then
          raise exception 'DT_INVALID:missing_expected_revision:Expected audio and video revisions are required when updating both slots.';
        end if;
      end if;
    elsif v_obj.status = 'active' then
      if v_obj.episode_id is not null and v_obj.episode_id <> v_episode_id then
        raise exception 'DT_CONFLICT:active_episode_mismatch:Selected active file is already linked to a different episode.';
      end if;
      if v_obj.episode_id is null then
        -- Attaching an unlinked active upload to an episode whose active ref does not already match
        -- mutates that episode slot and MUST supply a valid expected revision.
        if v_expected_cat = 'audio' and v_prev_audio_path is distinct from v_path and p_expected_audio_revision is null then
          raise exception 'DT_INVALID:missing_expected_revision:Expected audio revision is required to attach this audio file.';
        end if;
        if v_expected_cat = 'video' and v_prev_video_path is distinct from v_path and p_expected_video_revision is null then
          raise exception 'DT_INVALID:missing_expected_revision:Expected video revision is required to attach this video file.';
        end if;
      else
        if v_expected_cat = 'audio' and v_prev_audio_path is distinct from v_path then
          raise exception 'DT_CONFLICT:stale_media_revision:This episode''s media has changed since you opened this confirmation. Review the latest version before applying your selection.';
        end if;
        if v_expected_cat = 'video' and v_prev_video_path is distinct from v_path then
          raise exception 'DT_CONFLICT:stale_media_revision:This episode''s media has changed since you opened this confirmation. Review the latest version before applying your selection.';
        end if;
      end if;
    elsif v_obj.status <> 'staged' then
      raise exception 'DT_CONFLICT:object_status_conflict:Media file cannot be attached from status (%).', v_obj.status;
    end if;

    v_like_prefix :=
      pg_catalog.replace(
        pg_catalog.replace(
          pg_catalog.replace(v_slot_prefix, E'\\', E'\\\\'),
          '%', E'\\%'
        ),
        '_', E'\\_'
      ) || '%';

    if v_obj.status = 'staged' then
      -- Supersede any other active object strictly inside this exact slot directory
      update public.storage_objects so
      set status = 'superseded',
          updated_at = v_now
      where so.object_path like v_like_prefix escape E'\\'
        and pg_catalog.strpos(so.object_path, v_slot_prefix) = 1
        and pg_catalog.strpos(pg_catalog.substr(so.object_path, pg_catalog.char_length(v_slot_prefix) + 1), '/') = 0
        and so.id <> v_obj.id
        and so.status = 'active';
      get diagnostics v_superseded_delta = row_count;
      v_superseded_total := v_superseded_total + v_superseded_delta;
    end if;

    -- Link episode_id, align authoritative owner_uid, activate selected row, persist measured duration
    update public.storage_objects so
    set episode_id = v_episode_id,
        owner_uid = coalesce(v_story_owner_uid, so.owner_uid),
        status = 'active',
        duration_sec = coalesce(
          case when v_expected_cat = 'video' then v_video_dur else v_audio_dur end,
          so.duration_sec
        ),
        activated_at = case when so.status <> 'active' then v_now else coalesce(so.activated_at, v_now) end,
        needs_reconciliation = false,
        reconciliation_note = null,
        deletion_error = null,
        updated_at = v_now
    where so.id = v_obj.id;
    v_linked_count := v_linked_count + 1;

    if v_is_audio_managed and v_is_video_managed and v_audio_path = v_video_path then
      v_next_video_ref := jsonb_build_object('provider', 's3', 'id', v_path, 'type', 'video');
      v_next_audio_ref := jsonb_build_object('provider', 's3', 'id', v_path, 'type', 'audio');
      v_next_media_ref := v_next_audio_ref;
      v_resolved_video_dur := coalesce(v_video_dur, v_obj.duration_sec);
      if v_prev_video_path is distinct from v_path then
        v_video_changed := true;
        v_next_video_rev := v_next_video_rev + 1;
        v_next_video_dur := v_resolved_video_dur;
        v_next_dur := coalesce(v_resolved_video_dur, v_ep_dur, v_next_dur);
      else
        v_next_video_dur := coalesce(v_resolved_video_dur, v_next_video_dur);
        v_next_dur := coalesce(v_resolved_video_dur, v_ep_dur, v_next_dur);
      end if;
      if v_prev_audio_path is distinct from v_path then
        v_audio_changed := true;
        v_next_audio_rev := v_next_audio_rev + 1;
      end if;
    elsif v_expected_cat = 'audio' then
      v_next_audio_ref := jsonb_build_object('provider', 's3', 'id', v_path, 'type', 'audio');
      v_next_media_ref := v_next_audio_ref;
      v_resolved_audio_dur := coalesce(v_audio_dur, v_obj.duration_sec);
      if v_prev_audio_path is distinct from v_path then
        v_audio_changed := true;
        v_next_audio_rev := v_next_audio_rev + 1;
        -- Honest duration: never carry over the previous version's duration onto a new unmeasured file
        v_next_audio_dur := v_resolved_audio_dur;
        v_next_dur := coalesce(v_resolved_audio_dur, v_ep_dur, v_next_dur);
      else
        v_next_audio_dur := coalesce(v_resolved_audio_dur, v_next_audio_dur);
        v_next_dur := coalesce(v_resolved_audio_dur, v_ep_dur, v_next_dur);
      end if;
    else
      v_next_video_ref := jsonb_build_object('provider', 's3', 'id', v_path, 'type', 'video');
      v_resolved_video_dur := coalesce(v_video_dur, v_obj.duration_sec);
      if v_prev_video_path is distinct from v_path then
        v_video_changed := true;
        v_next_video_rev := v_next_video_rev + 1;
        v_next_video_dur := v_resolved_video_dur;
      else
        v_next_video_dur := coalesce(v_resolved_video_dur, v_next_video_dur);
      end if;
      if v_next_audio_dur is null and v_resolved_video_dur is not null then
        v_next_dur := v_resolved_video_dur;
      elsif v_ep_dur is not null and v_next_audio_dur is null then
        v_next_dur := v_ep_dur;
      end if;
    end if;
  end loop;

  if v_linked_count > 0 or v_audio_dur is not null or v_video_dur is not null or v_ep_dur is not null then
    update public.episodes e
    set audio_ref = v_next_audio_ref,
        media_ref = v_next_media_ref,
        video_media_ref = v_next_video_ref,
        audio_duration_sec = v_next_audio_dur,
        video_duration_sec = v_next_video_dur,
        duration_sec = greatest(1, coalesce(v_next_dur, e.duration_sec, 1)),
        audio_media_revision = v_next_audio_rev,
        video_media_revision = v_next_video_rev,
        updated_at = v_now
    where e.id = v_episode_id
      and e.story_id = v_story_id
      and coalesce(e.is_deleted, false) = false;
    v_ep_updated := found;

    if not v_ep_updated then
      raise exception 'DT_NOT_FOUND:episode_not_found:Failed to update episode media selection atomically.';
    end if;
  end if;

  return jsonb_build_object(
    'ok', true,
    'storyId', v_story_id,
    'episodeId', v_episode_id,
    'linkedCount', v_linked_count,
    'supersededCount', v_superseded_total,
    'episodeUpdated', v_ep_updated,
    'audioChanged', v_audio_changed,
    'videoChanged', v_video_changed,
    'audioObjectPath', v_audio_path,
    'videoObjectPath', v_video_path,
    'audioDurationSec', v_next_audio_dur,
    'videoDurationSec', v_next_video_dur,
    'durationSec', greatest(1, coalesce(v_next_dur, 1)),
    'audioMediaRevision', v_next_audio_rev,
    'videoMediaRevision', v_next_video_rev
  );
end;
$$;

revoke all on function public.commit_episode_media_selection(
  text, text, uuid, text, boolean, text, text, integer, integer, integer, integer, integer, text, text
) from public, anon, authenticated;

grant execute on function public.commit_episode_media_selection(
  text, text, uuid, text, boolean, text, text, integer, integer, integer, integer, integer, text, text
) to service_role;

-- 8b. Atomic RPC: Create or Update an episode WITH managed media selection,
--     optimistic concurrency checks, story count/format sync, and audit logging
--     inside ONE PostgreSQL transaction.
drop function if exists public.save_episode_with_media_atomic(
  text, text, text, uuid, text, boolean, integer, text, text, text, text, integer, integer, boolean, jsonb, jsonb, jsonb, integer, integer, integer, integer, text, text, boolean, boolean
);

drop function if exists public.save_episode_with_media_atomic(
  text, text, text, uuid, text, boolean, integer, text, text, text, text, integer, integer, boolean, jsonb, jsonb, jsonb, integer, integer, integer, integer, text, text, boolean, boolean, boolean, boolean, boolean, boolean, boolean, boolean, boolean, boolean
);

create or replace function public.save_episode_with_media_atomic(
  p_mode text,
  p_story_id text,
  p_episode_id text,
  p_actor_uid uuid,
  p_actor_email text default '',
  p_actor_is_admin boolean default false,
  p_episode_number integer default 1,
  p_title text default '',
  p_title_hi text default '',
  p_description text default '',
  p_description_hi text default '',
  p_duration_sec integer default 180,
  p_price_stars integer default 0,
  p_is_ending boolean default false,
  p_choice_point jsonb default null,
  p_audio_ref jsonb default null,
  p_video_ref jsonb default null,
  p_audio_duration_sec integer default null,
  p_video_duration_sec integer default null,
  p_expected_audio_revision integer default null,
  p_expected_video_revision integer default null,
  p_expected_audio_path text default null,
  p_expected_video_path text default null,
  p_update_audio_slot boolean default false,
  p_update_video_slot boolean default false,
  p_update_choice_point boolean default false,
  p_update_is_ending boolean default false,
  p_update_title_hi boolean default true,
  p_update_description boolean default true,
  p_update_description_hi boolean default true,
  p_update_duration_sec boolean default true,
  p_update_price_stars boolean default true,
  p_update_episode_number boolean default true
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_mode text := pg_catalog.lower(pg_catalog.btrim(coalesce(p_mode, '')));
  v_story_id text := pg_catalog.btrim(coalesce(p_story_id, ''));
  v_episode_id text := pg_catalog.btrim(coalesce(p_episode_id, ''));
  v_title text := pg_catalog.left(pg_catalog.btrim(coalesce(p_title, '')), 160);
  v_title_hi text := pg_catalog.left(coalesce(nullif(pg_catalog.btrim(coalesce(p_title_hi, '')), ''), v_title), 160);
  v_desc text := pg_catalog.left(pg_catalog.btrim(coalesce(p_description, '')), 600);
  v_desc_hi text := pg_catalog.left(coalesce(nullif(pg_catalog.btrim(coalesce(p_description_hi, '')), ''), v_desc), 600);
  v_ep_num integer := greatest(1, least(500, coalesce(p_episode_number, 1)));
  v_price integer := greatest(0, least(100000, coalesce(p_price_stars, 0)));
  v_fallback_dur integer := greatest(1, least(86400, coalesce(p_duration_sec, 180)));
  v_audio_dur_in integer := case
    when p_audio_duration_sec is not null and p_audio_duration_sec > 0 and p_audio_duration_sec <= 86400 then p_audio_duration_sec
    else null
  end;
  v_video_dur_in integer := case
    when p_video_duration_sec is not null and p_video_duration_sec > 0 and p_video_duration_sec <= 86400 then p_video_duration_sec
    else null
  end;
  v_story public.stories%rowtype;
  v_ep public.episodes%rowtype;
  v_existing_ep public.episodes%rowtype;
  v_actor_banned boolean := false;
  v_actor_disabled boolean := false;
  v_in_audio_path text := nullif(pg_catalog.btrim(coalesce(p_audio_ref->>'id', '')), '');
  v_in_video_path text := nullif(pg_catalog.btrim(coalesce(p_video_ref->>'id', '')), '');
  v_prev_audio_path text := null;
  v_prev_video_path text := null;
  v_target_audio_ref jsonb;
  v_target_video_ref jsonb;
  v_target_audio_path text := null;
  v_target_video_path text := null;
  v_is_audio_managed boolean := false;
  v_is_video_managed boolean := false;
  v_paths text[] := array[]::text[];
  v_path text;
  v_slot_prefix text;
  v_like_prefix text;
  v_lock_key bigint;
  v_expected_cat text;
  v_obj public.storage_objects%rowtype;
  v_superseded_delta integer := 0;
  v_superseded_total integer := 0;
  v_linked_count integer := 0;
  v_next_audio_dur integer := null;
  v_next_video_dur integer := null;
  v_next_dur integer := 180;
  v_next_audio_rev integer := 0;
  v_next_video_rev integer := 0;
  v_next_media_ref jsonb;
  v_resolved_audio_dur integer;
  v_resolved_video_dur integer;
  v_ep_count integer := 0;
  v_has_any_audio boolean := false;
  v_has_any_video boolean := false;
  v_has_any_choice boolean := false;
  v_next_format text := 'audio';
  v_audio_changed boolean := false;
  v_video_changed boolean := false;
  v_now timestamptz := pg_catalog.now();
begin
  if v_mode not in ('create', 'update') then
    raise exception 'DT_INVALID:invalid_mode:mode must be create or update.';
  end if;
  if v_story_id = '' or v_episode_id = '' or p_actor_uid is null then
    raise exception 'DT_INVALID:invalid_request:storyId, episodeId, and actorUid are required.';
  end if;
  if v_title = '' then
    raise exception 'DT_INVALID:missing_title:Episode title is required.';
  end if;
  if pg_catalog.strpos(v_episode_id, '/') > 0 or pg_catalog.strpos(v_episode_id, '..') > 0 then
    raise exception 'DT_INVALID:invalid_episode_id:Invalid episode ID.';
  end if;
  if p_expected_audio_revision is not null and p_expected_audio_revision < 0 then
    raise exception 'DT_INVALID:invalid_expected_revision:Expected audio revision must be a non-negative integer.';
  end if;
  if p_expected_video_revision is not null and p_expected_video_revision < 0 then
    raise exception 'DT_INVALID:invalid_expected_revision:Expected video revision must be a non-negative integer.';
  end if;

  select coalesce(p.banned, false), coalesce(p.is_disabled, false)
    into v_actor_banned, v_actor_disabled
  from public.profiles p
  where p.id = p_actor_uid;

  if v_actor_banned or v_actor_disabled then
    raise exception 'DT_FORBIDDEN:account_suspended:Suspended or disabled accounts cannot save episodes.';
  end if;

  select *
    into v_story
  from public.stories s
  where s.id = v_story_id
  for update;

  if not found then
    raise exception 'DT_NOT_FOUND:story_not_found:Parent story not found.';
  end if;
  if v_mode = 'create' and coalesce(v_story.is_deleted, false) then
    raise exception 'DT_NOT_FOUND:story_deleted:Cannot add episodes to a deleted story.';
  end if;
  if not coalesce(p_actor_is_admin, false) and v_story.creator_owner_uid is distinct from p_actor_uid then
    raise exception 'DT_FORBIDDEN:not_owner:You can only save episodes for stories you currently own.';
  end if;

  if v_mode = 'create' then
    select *
      into v_existing_ep
    from public.episodes e
    where e.id = v_episode_id
    for update;

    if found then
      if v_existing_ep.story_id = v_story_id
         and coalesce(v_existing_ep.is_deleted, false) = false
         and v_existing_ep.episode_number = v_ep_num
         and v_existing_ep.title = v_title
         and coalesce(v_existing_ep.audio_ref->>'id', '') = coalesce(v_in_audio_path, '')
         and coalesce(v_existing_ep.video_media_ref->>'id', '') = coalesce(v_in_video_path, '')
      then
        return jsonb_build_object(
          'ok', true,
          'idempotent', true,
          'storyId', v_story_id,
          'episodeId', v_existing_ep.id,
          'audioMediaRevision', v_existing_ep.audio_media_revision,
          'videoMediaRevision', v_existing_ep.video_media_revision,
          'audioDurationSec', v_existing_ep.audio_duration_sec,
          'videoDurationSec', v_existing_ep.video_duration_sec,
          'durationSec', v_existing_ep.duration_sec,
          'audioRef', v_existing_ep.audio_ref,
          'videoMediaRef', v_existing_ep.video_media_ref,
          'mediaRef', v_existing_ep.media_ref,
          'episodeCount', v_story.episode_count,
          'mediaCommitted', true
        );
      end if;
      raise exception 'DT_CONFLICT:episode_already_exists:An episode with this ID already exists.';
    end if;

    v_target_audio_ref := case when p_update_audio_slot then p_audio_ref else null end;
    v_target_video_ref := case when p_update_video_slot then p_video_ref else null end;
    v_prev_audio_path := null;
    v_prev_video_path := null;
    v_next_audio_rev := 0;
    v_next_video_rev := 0;
    v_next_audio_dur := v_audio_dur_in;
    v_next_video_dur := v_video_dur_in;
    v_next_dur := coalesce(v_audio_dur_in, v_video_dur_in, v_fallback_dur);
  else
    select *
      into v_ep
    from public.episodes e
    where e.id = v_episode_id
    for update;

    if not found or v_ep.story_id is distinct from v_story_id or coalesce(v_ep.is_deleted, false) then
      raise exception 'DT_NOT_FOUND:episode_not_found:Episode does not exist, belongs to another story, or is deleted.';
    end if;

    v_prev_audio_path := nullif(pg_catalog.btrim(coalesce(v_ep.audio_ref->>'id', '')), '');
    v_prev_video_path := nullif(pg_catalog.btrim(coalesce(v_ep.video_media_ref->>'id', '')), '');

    -- Strict optimistic concurrency check BEFORE any mutation.
    -- Modifying an existing episode's audio or video slot REQUIRES the corresponding
    -- authoritative expected revision (0 is valid; NULL is rejected).
    -- Untouched slots ignore stale expected revisions so independent audio/video edits never conflict.
    if coalesce(p_update_audio_slot, false) then
      if p_expected_audio_revision is null then
        raise exception 'DT_INVALID:missing_expected_revision:Expected audio revision is required when modifying episode audio.';
      end if;
      if v_ep.audio_media_revision <> p_expected_audio_revision then
        raise exception 'DT_CONFLICT:stale_media_revision:This episode was updated in another session. Refresh the latest version before saving your changes.';
      end if;
      if p_expected_audio_path is not null and coalesce(v_prev_audio_path, '') <> p_expected_audio_path then
        raise exception 'DT_CONFLICT:stale_media_revision:This episode was updated in another session. Refresh the latest version before saving your changes.';
      end if;
    end if;
    if coalesce(p_update_video_slot, false) then
      if p_expected_video_revision is null then
        raise exception 'DT_INVALID:missing_expected_revision:Expected video revision is required when modifying episode video.';
      end if;
      if v_ep.video_media_revision <> p_expected_video_revision then
        raise exception 'DT_CONFLICT:stale_media_revision:This episode was updated in another session. Refresh the latest version before saving your changes.';
      end if;
      if p_expected_video_path is not null and coalesce(v_prev_video_path, '') <> p_expected_video_path then
        raise exception 'DT_CONFLICT:stale_media_revision:This episode was updated in another session. Refresh the latest version before saving your changes.';
      end if;
    end if;

    -- Creators cannot modify episode price after creation; Admins can only when explicitly provided.
    if not coalesce(p_actor_is_admin, false) or not coalesce(p_update_price_stars, true) then
      v_price := coalesce(v_ep.price_stars, 0);
    end if;

    v_target_audio_ref := case when coalesce(p_update_audio_slot, false) then p_audio_ref else v_ep.audio_ref end;
    v_target_video_ref := case when coalesce(p_update_video_slot, false) then p_video_ref else v_ep.video_media_ref end;
    v_next_audio_rev := v_ep.audio_media_revision;
    v_next_video_rev := v_ep.video_media_revision;
    v_next_audio_dur := v_ep.audio_duration_sec;
    v_next_video_dur := v_ep.video_duration_sec;
    v_next_dur := case
      when coalesce(p_update_duration_sec, true) then v_fallback_dur
      else coalesce(v_ep.duration_sec, v_fallback_dur)
    end;
  end if;

  v_target_audio_path := case
    when p_update_audio_slot and v_target_audio_ref is not null and coalesce(v_target_audio_ref->>'provider', '') = 's3'
      then nullif(pg_catalog.btrim(coalesce(v_target_audio_ref->>'id', '')), '')
    else null
  end;
  v_target_video_path := case
    when p_update_video_slot and v_target_video_ref is not null and coalesce(v_target_video_ref->>'provider', '') = 's3'
      then nullif(pg_catalog.btrim(coalesce(v_target_video_ref->>'id', '')), '')
    else null
  end;

  v_is_audio_managed := v_target_audio_path is not null and pg_catalog.strpos(v_target_audio_path, 'Dhruv-Tales/') = 1;
  v_is_video_managed := v_target_video_path is not null and pg_catalog.strpos(v_target_video_path, 'Dhruv-Tales/') = 1;

  if v_is_audio_managed then
    v_paths := array_append(v_paths, v_target_audio_path);
  end if;
  if v_is_video_managed and v_target_video_path is distinct from v_target_audio_path then
    v_paths := array_append(v_paths, v_target_video_path);
  end if;

  -- Lock distinct slot directories in deterministic sorted order to prevent deadlocks
  for v_path in
    select p_val
    from pg_catalog.unnest(v_paths) as t(p_val)
    order by p_val asc
  loop
    v_slot_prefix := pg_catalog.regexp_replace(v_path, '[^/]+$', '');
    if v_slot_prefix = '' or v_slot_prefix = v_path or pg_catalog.strpos(v_slot_prefix, 'Dhruv-Tales/') <> 1 then
      raise exception 'DT_INVALID:invalid_object_path:Invalid relative media object path.';
    end if;
    v_lock_key := pg_catalog.hashtextextended('dt_media_slot:' || v_slot_prefix, 0);
    perform pg_catalog.pg_advisory_xact_lock(v_lock_key);
  end loop;

  -- Validate ALL managed storage objects BEFORE mutating episodes or storage_objects
  foreach v_path in array v_paths loop
    v_expected_cat := case
      when v_is_audio_managed and v_path = v_target_audio_path then 'audio'
      else 'video'
    end;
    if v_is_audio_managed and v_is_video_managed and v_target_audio_path = v_target_video_path then
      v_expected_cat := 'video';
    end if;

    v_slot_prefix := pg_catalog.regexp_replace(v_path, '[^/]+$', '');
    if pg_catalog.strpos(pg_catalog.lower(v_slot_prefix), '/demo/') > 0
       or pg_catalog.strpos(pg_catalog.lower(v_slot_prefix), '/cover/') > 0
       or pg_catalog.strpos(pg_catalog.lower(v_slot_prefix), '/trailer/') > 0
       or pg_catalog.strpos(pg_catalog.lower(v_slot_prefix), '_trailer/') > 0
    then
      raise exception 'DT_INVALID:invalid_slot_kind:Cannot attach demo, cover, or trailer media as an episode track.';
    end if;

    select *
      into v_obj
    from public.storage_objects so
    where so.object_path = v_path
    for update;

    if not found then
      raise exception 'DT_NOT_FOUND:object_not_found:Selected media file is not registered in storage_objects.';
    end if;

    if v_obj.status in ('pending_delete', 'deleted', 'delete_failed') then
      raise exception 'DT_CONFLICT:object_unavailable:Selected media file is deleted or unavailable and cannot be attached.';
    end if;

    if coalesce(v_obj.needs_reconciliation, false) then
      raise exception 'DT_CONFLICT:needs_reconciliation:Selected media file requires manual reconciliation before it can be attached.';
    end if;

    if v_obj.story_id is distinct from v_story_id then
      raise exception 'DT_CONFLICT:object_story_mismatch:Selected media file belongs to a different story.';
    end if;

    if v_obj.episode_id is not null and v_obj.episode_id is distinct from v_episode_id then
      raise exception 'DT_CONFLICT:object_episode_mismatch:Selected media file is already linked to a different episode.';
    end if;

    if v_obj.category is distinct from v_expected_cat
       and not (v_is_audio_managed and v_is_video_managed and v_target_audio_path = v_target_video_path)
    then
      raise exception 'DT_CONFLICT:category_mismatch:Selected media file type (%) does not match slot (%).', v_obj.category, v_expected_cat;
    end if;

    if v_obj.status = 'superseded' then
      raise exception 'DT_CONFLICT:superseded_requires_restore:This media version is archived and cannot be saved directly. Use Restore in Media Manager to reactivate it.';
    end if;

    if v_obj.status = 'active' then
      if v_obj.episode_id is not null and v_obj.episode_id <> v_episode_id then
        raise exception 'DT_CONFLICT:active_episode_mismatch:Selected active file is already linked to a different episode.';
      end if;
      if v_mode = 'create' and v_obj.episode_id is not null then
        raise exception 'DT_CONFLICT:object_already_active:Selected media file is already active on another episode.';
      end if;
      if v_mode <> 'create' and v_obj.episode_id is not null then
        if v_expected_cat = 'audio' and v_prev_audio_path is distinct from v_path then
          raise exception 'DT_CONFLICT:stale_media_revision:This episode was updated in another session. Refresh the latest version before saving your changes.';
        end if;
        if v_expected_cat = 'video' and v_prev_video_path is distinct from v_path then
          raise exception 'DT_CONFLICT:stale_media_revision:This episode was updated in another session. Refresh the latest version before saving your changes.';
        end if;
      end if;
    elsif v_obj.status <> 'staged' then
      raise exception 'DT_CONFLICT:object_status_conflict:Media file cannot be attached from status (%).', v_obj.status;
    end if;
  end loop;

  -- Activate staged files & compute new refs/revisions/durations
  foreach v_path in array v_paths loop
    v_expected_cat := case
      when v_is_audio_managed and v_path = v_target_audio_path then 'audio'
      else 'video'
    end;
    if v_is_audio_managed and v_is_video_managed and v_target_audio_path = v_target_video_path then
      v_expected_cat := 'video';
    end if;

    v_slot_prefix := pg_catalog.regexp_replace(v_path, '[^/]+$', '');
    v_like_prefix :=
      pg_catalog.replace(
        pg_catalog.replace(
          pg_catalog.replace(v_slot_prefix, E'\\', E'\\\\'),
          '%', E'\\%'
        ),
        '_', E'\\_'
      ) || '%';

    select *
      into v_obj
    from public.storage_objects so
    where so.object_path = v_path
    for update;

    if v_obj.status = 'staged' then
      update public.storage_objects so
      set status = 'superseded',
          updated_at = v_now
      where so.object_path like v_like_prefix escape E'\\'
        and pg_catalog.strpos(so.object_path, v_slot_prefix) = 1
        and pg_catalog.strpos(pg_catalog.substr(so.object_path, pg_catalog.char_length(v_slot_prefix) + 1), '/') = 0
        and so.id <> v_obj.id
        and so.status = 'active';
      get diagnostics v_superseded_delta = row_count;
      v_superseded_total := v_superseded_total + v_superseded_delta;
    end if;

    update public.storage_objects so
    set episode_id = v_episode_id,
        owner_uid = coalesce(v_story.creator_owner_uid, so.owner_uid),
        status = 'active',
        duration_sec = coalesce(
          case when v_expected_cat = 'video' then v_video_dur_in else v_audio_dur_in end,
          so.duration_sec
        ),
        activated_at = case when so.status <> 'active' then v_now else coalesce(so.activated_at, v_now) end,
        needs_reconciliation = false,
        reconciliation_note = null,
        deletion_error = null,
        updated_at = v_now
    where so.id = v_obj.id;
    v_linked_count := v_linked_count + 1;

    if v_is_audio_managed and v_is_video_managed and v_target_audio_path = v_target_video_path then
      v_resolved_video_dur := coalesce(v_video_dur_in, v_obj.duration_sec);
      v_target_video_ref := jsonb_build_object('provider', 's3', 'id', v_path, 'type', 'video');
      v_target_audio_ref := jsonb_build_object('provider', 's3', 'id', v_path, 'type', 'audio');
      if v_prev_video_path is distinct from v_path then
        v_video_changed := true;
        v_next_video_rev := v_next_video_rev + 1;
        v_next_video_dur := v_resolved_video_dur;
      else
        v_next_video_dur := coalesce(v_resolved_video_dur, v_next_video_dur);
      end if;
      if v_prev_audio_path is distinct from v_path then
        v_audio_changed := true;
        v_next_audio_rev := v_next_audio_rev + 1;
      end if;
      if v_resolved_video_dur is not null then
        v_next_dur := v_resolved_video_dur;
      end if;
    elsif v_expected_cat = 'audio' then
      v_resolved_audio_dur := coalesce(v_audio_dur_in, v_obj.duration_sec);
      v_target_audio_ref := jsonb_build_object('provider', 's3', 'id', v_path, 'type', 'audio');
      if v_prev_audio_path is distinct from v_path then
        v_audio_changed := true;
        v_next_audio_rev := v_next_audio_rev + 1;
        v_next_audio_dur := v_resolved_audio_dur;
      else
        v_next_audio_dur := coalesce(v_resolved_audio_dur, v_next_audio_dur);
      end if;
      if v_resolved_audio_dur is not null then
        v_next_dur := v_resolved_audio_dur;
      end if;
    else
      v_resolved_video_dur := coalesce(v_video_dur_in, v_obj.duration_sec);
      v_target_video_ref := jsonb_build_object('provider', 's3', 'id', v_path, 'type', 'video');
      if v_prev_video_path is distinct from v_path then
        v_video_changed := true;
        v_next_video_rev := v_next_video_rev + 1;
        v_next_video_dur := v_resolved_video_dur;
      else
        v_next_video_dur := coalesce(v_resolved_video_dur, v_next_video_dur);
      end if;
      if v_next_audio_dur is null and v_resolved_video_dur is not null then
        v_next_dur := v_resolved_video_dur;
      end if;
    end if;
  end loop;

  -- Non-managed slot change detection (e.g. clearing a slot or switching to demo)
  if p_update_audio_slot and not v_is_audio_managed then
    if v_prev_audio_path is distinct from nullif(pg_catalog.btrim(coalesce(v_target_audio_ref->>'id', '')), '') then
      v_audio_changed := true;
      v_next_audio_rev := v_next_audio_rev + 1;
      v_next_audio_dur := v_audio_dur_in;
    elsif v_audio_dur_in is not null then
      v_next_audio_dur := v_audio_dur_in;
    end if;
  end if;

  if p_update_video_slot and not v_is_video_managed then
    if v_prev_video_path is distinct from nullif(pg_catalog.btrim(coalesce(v_target_video_ref->>'id', '')), '') then
      v_video_changed := true;
      v_next_video_rev := v_next_video_rev + 1;
      v_next_video_dur := v_video_dur_in;
    elsif v_video_dur_in is not null then
      v_next_video_dur := v_video_dur_in;
    end if;
  end if;

  v_next_media_ref := coalesce(
    v_target_audio_ref,
    v_target_video_ref,
    case when v_mode = 'update' then v_ep.media_ref else null end,
    jsonb_build_object('provider', 'demo', 'id', v_episode_id, 'type', 'audio')
  );
  v_next_dur := greatest(1, coalesce(v_next_dur, v_fallback_dur, 1));

  if v_mode = 'create' then
    insert into public.episodes (
      id, story_id, creator_owner_uid, episode_number, title, title_hi,
      description, description_hi, duration_sec, audio_duration_sec, video_duration_sec,
      audio_media_revision, video_media_revision, price_stars,
      media_ref, audio_ref, video_media_ref, choice_point, is_ending,
      is_deleted, published_at, created_at, updated_at
    )
    values (
      v_episode_id, v_story_id, v_story.creator_owner_uid, v_ep_num, v_title, v_title_hi,
      v_desc, v_desc_hi, v_next_dur, v_next_audio_dur, v_next_video_dur,
      v_next_audio_rev, v_next_video_rev, v_price,
      v_next_media_ref, v_target_audio_ref, v_target_video_ref,
      case when coalesce(p_update_choice_point, false) or p_choice_point is not null then p_choice_point else null end,
      coalesce(p_is_ending, false),
      false, v_now, v_now, v_now
    );
  else
    -- Phase 3.6 PATCH-style update: omitted optional fields (especially choice_point & is_ending)
    -- ALWAYS preserve their current authoritative database values.
    update public.episodes e
    set episode_number = case when coalesce(p_update_episode_number, true) then v_ep_num else e.episode_number end,
        title = v_title,
        title_hi = case when coalesce(p_update_title_hi, true) then v_title_hi else e.title_hi end,
        description = case when coalesce(p_update_description, true) then v_desc else e.description end,
        description_hi = case when coalesce(p_update_description_hi, true) then v_desc_hi else e.description_hi end,
        duration_sec = v_next_dur,
        audio_duration_sec = v_next_audio_dur,
        video_duration_sec = v_next_video_dur,
        audio_media_revision = v_next_audio_rev,
        video_media_revision = v_next_video_rev,
        price_stars = v_price,
        media_ref = v_next_media_ref,
        audio_ref = v_target_audio_ref,
        video_media_ref = v_target_video_ref,
        choice_point = case when coalesce(p_update_choice_point, false) then p_choice_point else e.choice_point end,
        is_ending = case when coalesce(p_update_is_ending, false) then coalesce(p_is_ending, false) else e.is_ending end,
        updated_at = v_now
    where e.id = v_episode_id
      and e.story_id = v_story_id
      and coalesce(e.is_deleted, false) = false;
  end if;

  -- Keep parent story counts & capability flags strictly synchronized in the same transaction
  select
    count(*)::int,
    bool_or(e.audio_ref is not null and coalesce(e.audio_ref->>'type', 'audio') = 'audio'),
    bool_or(e.video_media_ref is not null),
    bool_or(e.choice_point is not null)
    into v_ep_count, v_has_any_audio, v_has_any_video, v_has_any_choice
  from public.episodes e
  where e.story_id = v_story_id
    and coalesce(e.is_deleted, false) = false;

  v_next_format := case
    when coalesce(v_has_any_video, false) and coalesce(v_has_any_audio, false) then 'hybrid'
    when coalesce(v_has_any_video, false) then 'video'
    else 'audio'
  end;

  update public.stories s
  set episode_count = coalesce(v_ep_count, 0),
      is_interactive = coalesce(v_has_any_choice, false),
      format = v_next_format,
      updated_at = v_now
  where s.id = v_story_id;

  insert into public.audit_logs (
    admin_id, admin_email, action, target, target_id, details, summary
  )
  values (
    p_actor_uid,
    coalesce(p_actor_email, ''),
    case when v_mode = 'create' then 'episode_create' else 'episode_update' end,
    'episodes',
    v_episode_id,
    jsonb_build_object(
      'storyId', v_story_id,
      'episodeNumber', v_ep_num,
      'priceStars', v_price,
      'audioChanged', v_audio_changed,
      'videoChanged', v_video_changed,
      'audioMediaRevision', v_next_audio_rev,
      'videoMediaRevision', v_next_video_rev,
      'linkedCount', v_linked_count,
      'supersededCount', v_superseded_total,
      'updateChoicePoint', coalesce(p_update_choice_point, false),
      'choicePointCleared', (coalesce(p_update_choice_point, false) and p_choice_point is null),
      'updateIsEnding', coalesce(p_update_is_ending, false),
      'actorIsAdmin', coalesce(p_actor_is_admin, false)
    ),
    pg_catalog.format(
      '%s Episode %s "%s" (%s stars)',
      case when v_mode = 'create' then 'Created' else 'Updated' end,
      v_ep_num,
      v_title,
      v_price
    )
  );

  return jsonb_build_object(
    'ok', true,
    'idempotent', false,
    'storyId', v_story_id,
    'episodeId', v_episode_id,
    'episodeNumber', v_ep_num,
    'title', v_title,
    'priceStars', v_price,
    'audioMediaRevision', v_next_audio_rev,
    'videoMediaRevision', v_next_video_rev,
    'audioDurationSec', v_next_audio_dur,
    'videoDurationSec', v_next_video_dur,
    'durationSec', v_next_dur,
    'audioRef', v_target_audio_ref,
    'videoMediaRef', v_target_video_ref,
    'mediaRef', v_next_media_ref,
    'audioChanged', v_audio_changed,
    'videoChanged', v_video_changed,
    'linkedCount', v_linked_count,
    'supersededCount', v_superseded_total,
    'episodeCount', coalesce(v_ep_count, 0),
    'storyFormat', v_next_format,
    'isInteractive', coalesce(v_has_any_choice, false),
    'mediaCommitted', true
  );
end;
$$;

revoke all on function public.save_episode_with_media_atomic(
  text, text, text, uuid, text, boolean, integer, text, text, text, text, integer, integer, boolean, jsonb, jsonb, jsonb, integer, integer, integer, integer, text, text, boolean, boolean, boolean, boolean, boolean, boolean, boolean, boolean, boolean, boolean
) from public, anon, authenticated;

grant execute on function public.save_episode_with_media_atomic(
  text, text, text, uuid, text, boolean, integer, text, text, text, text, integer, integer, boolean, jsonb, jsonb, jsonb, integer, integer, integer, integer, text, text, boolean, boolean, boolean, boolean, boolean, boolean, boolean, boolean, boolean, boolean
) to service_role;

-- 9. Atomic RPC: Restore a previous archived episode media version safely.
--    Strictly aborts & rolls back if episode is missing/deleted, story mismatches,
--    row is ambiguous (needs_reconciliation), slot type is unsupported, ownership
--    fails against authoritative stories.creator_owner_uid, expected revision is
--    missing/stale, or episode update affects 0 rows. Never resets MAX(version).
drop function if exists public.restore_storage_object_version(uuid, uuid, text, boolean);
drop function if exists public.restore_storage_object_version(uuid, uuid, text, boolean, integer, text);

create or replace function public.restore_storage_object_version(
  p_storage_object_id uuid,
  p_actor_uid uuid,
  p_actor_email text default '',
  p_actor_is_admin boolean default false,
  p_expected_revision integer default null,
  p_expected_active_path text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_target public.storage_objects%rowtype;
  v_story_owner_uid uuid;
  v_story_title text := '';
  v_ep_story_id text;
  v_ep_title text := '';
  v_ep_number integer := null;
  v_ep_deleted boolean := false;
  v_ep_audio_dur integer;
  v_ep_video_dur integer;
  v_ep_dur integer;
  v_slot_prefix text;
  v_lower_slot text;
  v_like_prefix text;
  v_lock_key bigint;
  v_prev_active_path text := null;
  v_superseded_count integer := 0;
  v_ep_rows integer := 0;
  v_media_ref jsonb;
  v_new_dur integer := null;
  v_ep_audio_rev integer := 0;
  v_ep_video_rev integer := 0;
  v_next_audio_dur integer := null;
  v_next_video_dur integer := null;
  v_actor_banned boolean := false;
  v_actor_disabled boolean := false;
  v_now timestamptz := pg_catalog.now();
begin
  if p_storage_object_id is null or p_actor_uid is null then
    raise exception 'DT_INVALID:invalid_request:storageObjectId and actorUid are required.';
  end if;
  if p_expected_revision is not null and p_expected_revision < 0 then
    raise exception 'DT_INVALID:invalid_expected_revision:Expected media revision must be a non-negative integer.';
  end if;

  select coalesce(p.banned, false), coalesce(p.is_disabled, false)
    into v_actor_banned, v_actor_disabled
  from public.profiles p
  where p.id = p_actor_uid;

  if v_actor_banned or v_actor_disabled then
    raise exception 'DT_FORBIDDEN:account_suspended:Suspended or disabled accounts cannot restore media.';
  end if;

  select *
    into v_target
  from public.storage_objects so
  where so.id = p_storage_object_id;

  if not found then
    raise exception 'DT_NOT_FOUND:object_not_found:Media version record not found.';
  end if;

  select s.creator_owner_uid, coalesce(s.title, '')
    into v_story_owner_uid, v_story_title
  from public.stories s
  where s.id = v_target.story_id;

  if not found then
    raise exception 'DT_NOT_FOUND:story_not_found:Parent story not found.';
  end if;

  -- Strictly authorize by authoritative stories.creator_owner_uid (or Admin).
  -- Former owners after story transfer do NOT retain access.
  if not coalesce(p_actor_is_admin, false) and v_story_owner_uid is distinct from p_actor_uid then
    raise exception 'DT_FORBIDDEN:not_owner:You can only restore media versions belonging to stories you currently own.';
  end if;

  v_slot_prefix := pg_catalog.regexp_replace(v_target.object_path, '[^/]+$', '');
  v_lower_slot := pg_catalog.lower(v_slot_prefix);
  if v_slot_prefix = ''
     or v_slot_prefix = v_target.object_path
     or pg_catalog.right(v_slot_prefix, 1) <> '/'
     or pg_catalog.strpos(v_slot_prefix, 'Dhruv-Tales/') <> 1
  then
    raise exception 'DT_INVALID:invalid_slot_prefix:Invalid stored media path.';
  end if;

  -- Do not silently pretend to restore unsupported non-episode slots
  if v_target.category not in ('audio', 'video')
     or pg_catalog.strpos(v_lower_slot, '/demo/') > 0
     or pg_catalog.strpos(v_lower_slot, '/cover/') > 0
     or pg_catalog.strpos(v_lower_slot, '/trailer/') > 0
     or pg_catalog.strpos(v_lower_slot, '_trailer/') > 0
  then
    raise exception 'DT_CONFLICT:restore_not_supported:Restore is supported for episode audio and video versions only.';
  end if;

  if v_target.category = 'audio' and pg_catalog.strpos(v_lower_slot, '/video/') > 0 then
    raise exception 'DT_CONFLICT:slot_category_mismatch:Object category does not match storage slot directory.';
  end if;
  if v_target.category = 'video' and pg_catalog.strpos(v_lower_slot, '/audio/') > 0 then
    raise exception 'DT_CONFLICT:slot_category_mismatch:Object category does not match storage slot directory.';
  end if;

  v_like_prefix :=
    pg_catalog.replace(
      pg_catalog.replace(
        pg_catalog.replace(v_slot_prefix, E'\\', E'\\\\'),
        '%', E'\\%'
      ),
      '_', E'\\_'
    ) || '%';

  v_lock_key := pg_catalog.hashtextextended('dt_media_slot:' || v_slot_prefix, 0);
  perform pg_catalog.pg_advisory_xact_lock(v_lock_key);

  -- Re-read target under lock
  select *
    into v_target
  from public.storage_objects so
  where so.id = p_storage_object_id
  for update;

  if v_target.status = 'active' then
    if v_target.episode_id is not null then
      select e.audio_duration_sec, e.video_duration_sec, e.audio_media_revision, e.video_media_revision
        into v_ep_audio_dur, v_ep_video_dur, v_ep_audio_rev, v_ep_video_rev
      from public.episodes e
      where e.id = v_target.episode_id;
    end if;
    return jsonb_build_object(
      'ok', true,
      'idempotent', true,
      'storageObjectId', v_target.id,
      'objectPath', v_target.object_path,
      'storyId', v_target.story_id,
      'episodeId', v_target.episode_id,
      'category', v_target.category,
      'version', v_target.version,
      'durationSec', v_target.duration_sec,
      'durationMeasured', (v_target.duration_sec is not null and v_target.duration_sec > 0),
      'audioDurationSec', v_ep_audio_dur,
      'videoDurationSec', v_ep_video_dur,
      'audioMediaRevision', coalesce(v_ep_audio_rev, 0),
      'videoMediaRevision', coalesce(v_ep_video_rev, 0),
      'previousActiveObjectPath', v_target.object_path,
      'supersededCount', 0,
      'episodeUpdated', false
    );
  end if;

  if v_target.status <> 'superseded' then
    raise exception 'DT_CONFLICT:object_not_restorable:Only archived (superseded) versions can be restored (current status: %).', v_target.status;
  end if;

  if coalesce(v_target.needs_reconciliation, false) then
    raise exception 'DT_CONFLICT:needs_reconciliation:This file has an unresolved or ambiguous episode link and cannot be restored until reconciled.';
  end if;

  if v_target.episode_id is null then
    raise exception 'DT_CONFLICT:missing_episode_link:This file is not linked to an episode record and cannot be restored.';
  end if;

  -- Validate parent episode BEFORE mutating any active/superseded rows
  select e.story_id, coalesce(e.title, ''), e.episode_number, coalesce(e.is_deleted, false),
         e.audio_duration_sec, e.video_duration_sec, e.duration_sec,
         e.audio_media_revision, e.video_media_revision,
         nullif(pg_catalog.btrim(coalesce(e.audio_ref->>'id', '')), ''),
         nullif(pg_catalog.btrim(coalesce(e.video_media_ref->>'id', '')), '')
    into v_ep_story_id, v_ep_title, v_ep_number, v_ep_deleted,
         v_ep_audio_dur, v_ep_video_dur, v_ep_dur,
         v_ep_audio_rev, v_ep_video_rev,
         v_prev_active_path,
         v_lower_slot
  from public.episodes e
  where e.id = v_target.episode_id
  for update;

  if not found then
    raise exception 'DT_NOT_FOUND:episode_not_found:Linked episode no longer exists. Restore aborted safely.';
  end if;
  if v_ep_story_id is distinct from v_target.story_id then
    raise exception 'DT_CONFLICT:episode_story_mismatch:Linked episode belongs to a different story. Restore aborted safely.';
  end if;
  if v_ep_deleted then
    raise exception 'DT_CONFLICT:episode_deleted:Linked episode is deleted. Restore the episode before restoring its media version.';
  end if;

  -- Strict optimistic concurrency check on Restore (prevents outdated confirmations
  -- from silently overriding a newer replacement or restoration).
  if p_expected_revision is null then
    raise exception 'DT_INVALID:missing_expected_revision:Expected media revision is required to restore a version safely.';
  end if;
  if v_target.category = 'audio' then
    if coalesce(v_ep_audio_rev, 0) <> p_expected_revision then
      raise exception 'DT_CONFLICT:stale_media_revision:This episode''s media has changed since you opened this confirmation. Review the latest version before restoring.';
    end if;
    if p_expected_active_path is not null and coalesce(v_prev_active_path, '') <> p_expected_active_path then
      raise exception 'DT_CONFLICT:stale_media_revision:This episode''s media has changed since you opened this confirmation. Review the latest version before restoring.';
    end if;
  elsif v_target.category = 'video' then
    if coalesce(v_ep_video_rev, 0) <> p_expected_revision then
      raise exception 'DT_CONFLICT:stale_media_revision:This episode''s media has changed since you opened this confirmation. Review the latest version before restoring.';
    end if;
    if p_expected_active_path is not null and coalesce(v_lower_slot, '') <> p_expected_active_path then
      raise exception 'DT_CONFLICT:stale_media_revision:This episode''s media has changed since you opened this confirmation. Review the latest version before restoring.';
    end if;
  end if;

  -- Guard against restoring a path that has an active deletion operation in flight
  if exists (
    select 1 from public.media_deletion_operations mdo
    where mdo.storage_object_id = v_target.id
      and mdo.status in ('pending', 'storage_deleted')
  ) then
    raise exception 'DT_CONFLICT:deletion_in_progress:This version has an unfinished deletion operation and cannot be restored.';
  end if;

  -- Locate current active path (for response & audit log)
  v_prev_active_path := null;
  select so.object_path
    into v_prev_active_path
  from public.storage_objects so
  where so.object_path like v_like_prefix escape E'\\'
    and pg_catalog.strpos(so.object_path, v_slot_prefix) = 1
    and pg_catalog.strpos(pg_catalog.substr(so.object_path, pg_catalog.char_length(v_slot_prefix) + 1), '/') = 0
    and so.id <> v_target.id
    and so.status = 'active'
  order by so.updated_at desc
  limit 1;

  -- Demote all other active versions in THIS exact slot
  update public.storage_objects so
  set status = 'superseded',
      updated_at = v_now
  where so.object_path like v_like_prefix escape E'\\'
    and pg_catalog.strpos(so.object_path, v_slot_prefix) = 1
    and pg_catalog.strpos(pg_catalog.substr(so.object_path, pg_catalog.char_length(v_slot_prefix) + 1), '/') = 0
    and so.id <> v_target.id
    and so.status = 'active';
  get diagnostics v_superseded_count = row_count;

  -- Activate restored version with fresh restore epoch timestamp & authoritative owner
  update public.storage_objects so
  set status = 'active',
      owner_uid = coalesce(v_story_owner_uid, so.owner_uid),
      activated_at = v_now,
      last_restored_at = v_now,
      last_restored_by_uid = p_actor_uid,
      deletion_error = null,
      updated_at = v_now
  where so.id = v_target.id;

  -- Atomically update authoritative episode media ref & format-specific duration
  v_media_ref := jsonb_build_object(
    'provider', 's3',
    'id', v_target.object_path,
    'type', v_target.category
  );

  if v_target.category = 'audio' then
    -- Honest duration: when restored version's duration_sec is NULL, clear audio_duration_sec
    -- instead of carrying over the previous version's duration.
    v_next_audio_dur := v_target.duration_sec;
    v_next_video_dur := v_ep_video_dur;
    v_new_dur := v_target.duration_sec;
    update public.episodes e
    set audio_ref = v_media_ref,
        media_ref = v_media_ref,
        audio_duration_sec = v_target.duration_sec,
        duration_sec = case
          when v_target.duration_sec is not null then v_target.duration_sec
          else greatest(1, coalesce(e.duration_sec, 1))
        end,
        audio_media_revision = e.audio_media_revision + 1,
        updated_at = v_now
    where e.id = v_target.episode_id
      and e.story_id = v_target.story_id
      and coalesce(e.is_deleted, false) = false
    returning e.audio_media_revision, e.video_media_revision
      into v_ep_audio_rev, v_ep_video_rev;
    get diagnostics v_ep_rows = row_count;
  elsif v_target.category = 'video' then
    v_next_audio_dur := v_ep_audio_dur;
    v_next_video_dur := v_target.duration_sec;
    v_new_dur := v_target.duration_sec;
    update public.episodes e
    set video_media_ref = v_media_ref,
        video_duration_sec = v_target.duration_sec,
        duration_sec = case
          when v_target.duration_sec is not null and e.audio_duration_sec is null then v_target.duration_sec
          else greatest(1, coalesce(e.duration_sec, 1))
        end,
        video_media_revision = e.video_media_revision + 1,
        updated_at = v_now
    where e.id = v_target.episode_id
      and e.story_id = v_target.story_id
      and coalesce(e.is_deleted, false) = false
    returning e.audio_media_revision, e.video_media_revision
      into v_ep_audio_rev, v_ep_video_rev;
    get diagnostics v_ep_rows = row_count;
  end if;

  if v_ep_rows <> 1 then
    raise exception 'DT_CONFLICT:episode_update_failed:Episode media reference could not be updated atomically. Restore aborted.';
  end if;

  insert into public.audit_logs (
    admin_id, admin_email, action, target, target_id, details, summary
  )
  values (
    p_actor_uid,
    coalesce(p_actor_email, ''),
    'media_version_restore',
    'storage_objects',
    v_target.id::text,
    jsonb_build_object(
      'storyId', v_target.story_id,
      'storyTitle', v_story_title,
      'episodeId', v_target.episode_id,
      'episodeNumber', v_ep_number,
      'episodeTitle', v_ep_title,
      'category', v_target.category,
      'restoredVersion', v_target.version,
      'previousActiveObjectPath', v_prev_active_path,
      'restoredObjectPath', v_target.object_path,
      'durationSec', v_target.duration_sec,
      'durationMeasured', (v_target.duration_sec is not null),
      'audioMediaRevision', v_ep_audio_rev,
      'videoMediaRevision', v_ep_video_rev,
      'actorIsAdmin', coalesce(p_actor_is_admin, false)
    ),
    pg_catalog.format(
      'Restored %s v%s for "%s"%s',
      v_target.category,
      v_target.version,
      coalesce(nullif(v_story_title, ''), v_target.story_id),
      case when v_ep_number is not null then ' Ep ' || v_ep_number else '' end
    )
  );

  return jsonb_build_object(
    'ok', true,
    'idempotent', false,
    'storageObjectId', v_target.id,
    'objectPath', v_target.object_path,
    'storyId', v_target.story_id,
    'episodeId', v_target.episode_id,
    'category', v_target.category,
    'version', v_target.version,
    'durationSec', v_target.duration_sec,
    'durationMeasured', (v_target.duration_sec is not null),
    'audioDurationSec', v_next_audio_dur,
    'videoDurationSec', v_next_video_dur,
    'episodeDurationSec', v_new_dur,
    'audioMediaRevision', v_ep_audio_rev,
    'videoMediaRevision', v_ep_video_rev,
    'previousActiveObjectPath', v_prev_active_path,
    'supersededCount', v_superseded_count,
    'restoredAt', v_now,
    'episodeUpdated', true
  );
end;
$$;

revoke all on function public.restore_storage_object_version(uuid, uuid, text, boolean, integer, text) from public, anon, authenticated;
grant execute on function public.restore_storage_object_version(uuid, uuid, text, boolean, integer, text) to service_role;

-- 10. Atomic RPC: Begin a durable manual deletion operation for an archived or
--     unreferenced staged version. Strictly enforces authoritative ownership,
--     active/referenced protection (for BOTH Creators and Admins), and exact
--     operation matching on retries.
create or replace function public.begin_media_deletion_operation(
  p_storage_object_id uuid,
  p_actor_uid uuid,
  p_actor_is_admin boolean default false,
  p_retry_operation_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_target public.storage_objects%rowtype;
  v_op public.media_deletion_operations%rowtype;
  v_story_owner_uid uuid;
  v_slot_prefix text;
  v_lock_key bigint;
  v_actor_banned boolean := false;
  v_actor_disabled boolean := false;
  v_ref_count integer := 0;
  v_now timestamptz := pg_catalog.now();
begin
  if p_storage_object_id is null or p_actor_uid is null then
    raise exception 'DT_INVALID:invalid_request:storageObjectId and actorUid are required.';
  end if;

  select coalesce(p.banned, false), coalesce(p.is_disabled, false)
    into v_actor_banned, v_actor_disabled
  from public.profiles p
  where p.id = p_actor_uid;

  if v_actor_banned or v_actor_disabled then
    raise exception 'DT_FORBIDDEN:account_suspended:Suspended or disabled accounts cannot delete media.';
  end if;

  select *
    into v_target
  from public.storage_objects so
  where so.id = p_storage_object_id;

  if not found then
    raise exception 'DT_NOT_FOUND:object_not_found:Media version record not found.';
  end if;

  select s.creator_owner_uid
    into v_story_owner_uid
  from public.stories s
  where s.id = v_target.story_id;

  -- Strictly authorize by authoritative stories.creator_owner_uid (or Admin).
  if not coalesce(p_actor_is_admin, false) and v_story_owner_uid is distinct from p_actor_uid then
    raise exception 'DT_FORBIDDEN:not_owner:You can only delete unused media belonging to stories you currently own.';
  end if;

  v_slot_prefix := pg_catalog.regexp_replace(v_target.object_path, '[^/]+$', '');
  v_lock_key := pg_catalog.hashtextextended('dt_media_slot:' || v_slot_prefix, 0);
  perform pg_catalog.pg_advisory_xact_lock(v_lock_key);

  select *
    into v_target
  from public.storage_objects so
  where so.id = p_storage_object_id
  for update;

  if v_target.status = 'deleted' then
    return jsonb_build_object(
      'ok', true,
      'alreadyDeleted', true,
      'storageObjectId', v_target.id,
      'objectPath', v_target.object_path,
      'status', 'deleted'
    );
  end if;

  if v_target.status = 'active' then
    raise exception 'DT_CONFLICT:cannot_delete_active:Active media versions cannot be deleted. Replace or restore another version first.';
  end if;

  if v_target.status not in ('superseded', 'staged', 'delete_failed', 'pending_delete') then
    raise exception 'DT_CONFLICT:object_not_deletable:Media version cannot be deleted from status (%).', v_target.status;
  end if;

  -- Check ALL episodes (including soft-deleted for admin recovery)
  select count(*)
    into v_ref_count
  from public.episodes e
  where coalesce(e.media_ref->>'id', '') = v_target.object_path
     or coalesce(e.audio_ref->>'id', '') = v_target.object_path
     or coalesce(e.video_media_ref->>'id', '') = v_target.object_path;

  if v_ref_count > 0 then
    raise exception 'DT_CONFLICT:object_referenced:This file is still referenced by % episode record(s) and cannot be deleted.', v_ref_count;
  end if;

  -- Check ALL stories (cover, backdrop, trailer)
  select count(*)
    into v_ref_count
  from public.stories s
  where coalesce(to_jsonb(s)->>'cover_url', '') = v_target.object_path
     or coalesce(to_jsonb(s)->>'backdrop_url', '') = v_target.object_path
     or coalesce(to_jsonb(s)->'trailer_media_ref'->>'id', '') = v_target.object_path;

  if v_ref_count > 0 then
    raise exception 'DT_CONFLICT:object_referenced:This file is still referenced by % story record(s) and cannot be deleted.', v_ref_count;
  end if;

  -- Guard against duplicate storage_objects rows sharing the same object_path in active/staged state
  if exists (
    select 1 from public.storage_objects so2
    where so2.object_path = v_target.object_path
      and so2.id <> v_target.id
      and so2.status in ('active', 'staged')
  ) then
    raise exception 'DT_CONFLICT:object_shared_active:This object path is actively used by another record.';
  end if;

  if p_retry_operation_id is not null then
    select *
      into v_op
    from public.media_deletion_operations mdo
    where mdo.id = p_retry_operation_id
    for update;

    if not found then
      raise exception 'DT_NOT_FOUND:operation_not_found:Retry deletion operation not found.';
    end if;
    if v_op.storage_object_id is distinct from v_target.id then
      raise exception 'DT_CONFLICT:operation_mismatch:Retry operation does not match the target storage object.';
    end if;
  else
    select *
      into v_op
    from public.media_deletion_operations mdo
    where mdo.storage_object_id = v_target.id
      and mdo.status in ('pending', 'storage_deleted')
    order by mdo.created_at desc
    limit 1
    for update;
  end if;

  if found then
    if v_op.status = 'completed' then
      return jsonb_build_object(
        'ok', true,
        'alreadyDeleted', true,
        'operationId', v_op.id,
        'storageObjectId', v_target.id,
        'objectPath', v_target.object_path,
        'status', 'completed'
      );
    end if;

    if v_op.status = 'cancelled' then
      raise exception 'DT_CONFLICT:operation_cancelled:This deletion operation was cancelled. Start a new deletion request instead.';
    end if;

    update public.media_deletion_operations mdo
    set status = case when mdo.status = 'storage_deleted' or mdo.b2_verified_removed then 'storage_deleted' else 'pending' end,
        owner_uid = coalesce(v_story_owner_uid, mdo.owner_uid),
        attempts = mdo.attempts + 1,
        error_message = null,
        requested_by_uid = p_actor_uid,
        updated_at = v_now
    where mdo.id = v_op.id
    returning * into v_op;
  else
    insert into public.media_deletion_operations (
      storage_object_id, object_path, story_id, episode_id, owner_uid,
      requested_by_uid, category, version, size_bytes, status, attempts,
      created_at, updated_at
    )
    values (
      v_target.id, v_target.object_path, v_target.story_id, v_target.episode_id,
      coalesce(v_story_owner_uid, v_target.owner_uid),
      p_actor_uid, v_target.category, v_target.version, greatest(0, coalesce(v_target.size_bytes, 0)),
      'pending', 1, v_now, v_now
    )
    returning * into v_op;
  end if;

  update public.storage_objects so
  set status = 'pending_delete',
      owner_uid = coalesce(v_story_owner_uid, so.owner_uid),
      deletion_attempts = so.deletion_attempts + 1,
      deletion_error = null,
      updated_at = v_now
  where so.id = v_target.id;

  return jsonb_build_object(
    'ok', true,
    'alreadyDeleted', false,
    'alreadyStorageDeleted', (v_op.status = 'storage_deleted' or v_op.b2_verified_removed),
    'operationId', v_op.id,
    'storageObjectId', v_target.id,
    'objectPath', v_target.object_path,
    'storyId', v_target.story_id,
    'episodeId', v_target.episode_id,
    'ownerUid', coalesce(v_story_owner_uid, v_target.owner_uid),
    'category', v_target.category,
    'version', v_target.version,
    'sizeBytes', v_target.size_bytes,
    'status', v_op.status
  );
end;
$$;

revoke all on function public.begin_media_deletion_operation(uuid, uuid, boolean, uuid) from public, anon, authenticated;
grant execute on function public.begin_media_deletion_operation(uuid, uuid, boolean, uuid) to service_role;

-- 11. Atomic RPC: Finalize a deletion operation with strict terminal states.
--     - 'completed' and 'cancelled' are strictly terminal (late 'failed'/'cancelled'/
--       'storage_deleted' callbacks are idempotent no-ops with zero duplicate audits).
--     - 'storage_deleted' (b2_verified_removed = true) can NEVER be downgraded to
--       'failed' or 'cancelled' by stale callbacks.
--     - 'deleted' storage_objects rows can NEVER revert to 'superseded'/'delete_failed'.
create or replace function public.finalize_media_deletion_operation(
  p_operation_id uuid,
  p_outcome text,
  p_actor_uid uuid,
  p_actor_email text default '',
  p_versions_found integer default 0,
  p_versions_deleted integer default 0,
  p_delete_markers_removed integer default 0,
  p_b2_verified_removed boolean default false,
  p_cdn_purge_status text default 'not_attempted',
  p_error_message text default null,
  p_is_recovery boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_op public.media_deletion_operations%rowtype;
  v_storage_status text := null;
  v_outcome text := pg_catalog.lower(pg_catalog.btrim(coalesce(p_outcome, '')));
  v_now timestamptz := pg_catalog.now();
  v_audit_action text;
  v_audit_summary text;
begin
  if p_operation_id is null or v_outcome not in ('storage_deleted', 'completed', 'failed', 'cancelled') then
    raise exception 'DT_INVALID:invalid_request:Valid operationId and outcome are required.';
  end if;

  select *
    into v_op
  from public.media_deletion_operations mdo
  where mdo.id = p_operation_id
  for update;

  if not found then
    raise exception 'DT_NOT_FOUND:operation_not_found:Deletion operation not found.';
  end if;

  if v_op.storage_object_id is not null then
    select so.status
      into v_storage_status
    from public.storage_objects so
    where so.id = v_op.storage_object_id
    for update;
  end if;

  -- Strictly terminal state: completed (ignore ANY delayed failed/cancelled/duplicate callback)
  if v_op.status = 'completed' then
    return jsonb_build_object(
      'ok', true,
      'idempotent', true,
      'operationId', v_op.id,
      'status', 'completed',
      'storageStatus', coalesce(v_storage_status, 'deleted')
    );
  end if;

  -- Strictly terminal state: cancelled (ignore delayed failed/storage_deleted/completed callbacks)
  if v_op.status = 'cancelled' then
    return jsonb_build_object(
      'ok', true,
      'idempotent', true,
      'operationId', v_op.id,
      'status', 'cancelled',
      'storageStatus', coalesce(v_storage_status, 'superseded')
    );
  end if;

  -- Never downgrade an already verified physical storage deletion via late failed/cancelled
  if (v_op.status = 'storage_deleted' or v_op.b2_verified_removed) and v_outcome in ('failed', 'cancelled') then
    update public.media_deletion_operations mdo
    set error_message = coalesce(mdo.error_message, pg_catalog.left(coalesce(p_error_message, ''), 500)),
        updated_at = v_now
    where mdo.id = v_op.id;

    return jsonb_build_object(
      'ok', true,
      'idempotent', true,
      'preservedStorageDeleted', true,
      'operationId', v_op.id,
      'status', 'storage_deleted',
      'storageStatus', coalesce(v_storage_status, 'pending_delete')
    );
  end if;

  if v_outcome = 'completed' and not coalesce(p_b2_verified_removed, false) and not v_op.b2_verified_removed then
    raise exception 'DT_CONFLICT:b2_not_verified:Cannot mark media deleted without verified Backblaze removal.';
  end if;

  if v_outcome = 'storage_deleted' then
    update public.media_deletion_operations mdo
    set status = 'storage_deleted',
        versions_found = greatest(mdo.versions_found, coalesce(p_versions_found, 0)),
        versions_deleted = greatest(mdo.versions_deleted, coalesce(p_versions_deleted, 0)),
        delete_markers_removed = greatest(mdo.delete_markers_removed, coalesce(p_delete_markers_removed, 0)),
        b2_verified_removed = (mdo.b2_verified_removed or coalesce(p_b2_verified_removed, false)),
        cdn_purge_status = coalesce(nullif(p_cdn_purge_status, ''), mdo.cdn_purge_status),
        updated_at = v_now
    where mdo.id = v_op.id;

    return jsonb_build_object(
      'ok', true,
      'idempotent', (v_op.status = 'storage_deleted'),
      'operationId', v_op.id,
      'status', 'storage_deleted',
      'storageStatus', coalesce(v_storage_status, 'pending_delete')
    );
  end if;

  if v_outcome = 'completed' then
    update public.media_deletion_operations mdo
    set status = 'completed',
        versions_found = greatest(mdo.versions_found, coalesce(p_versions_found, 0)),
        versions_deleted = greatest(mdo.versions_deleted, coalesce(p_versions_deleted, 0)),
        delete_markers_removed = greatest(mdo.delete_markers_removed, coalesce(p_delete_markers_removed, 0)),
        b2_verified_removed = true,
        cdn_purge_status = coalesce(nullif(p_cdn_purge_status, ''), mdo.cdn_purge_status),
        error_message = null,
        updated_at = v_now,
        completed_at = v_now
    where mdo.id = v_op.id;

    if v_op.storage_object_id is not null then
      update public.storage_objects so
      set status = 'deleted',
          deleted_at = coalesce(so.deleted_at, v_now),
          deleted_by_uid = coalesce(so.deleted_by_uid, p_actor_uid),
          deletion_error = null,
          updated_at = v_now
      where so.id = v_op.storage_object_id
        and so.status <> 'active';
    end if;

    v_audit_action := case when coalesce(p_is_recovery, false) then 'media_deletion_recovered' else 'media_version_delete' end;
    v_audit_summary := pg_catalog.format(
      'Permanently deleted unused %s v%s (%s bytes)',
      v_op.category, v_op.version, v_op.size_bytes
    );

    insert into public.audit_logs (admin_id, admin_email, action, target, target_id, details, summary)
    values (
      p_actor_uid,
      coalesce(p_actor_email, ''),
      v_audit_action,
      'storage_objects',
      coalesce(v_op.storage_object_id::text, v_op.object_path),
      jsonb_build_object(
        'operationId', v_op.id,
        'storyId', v_op.story_id,
        'episodeId', v_op.episode_id,
        'category', v_op.category,
        'version', v_op.version,
        'sizeBytes', v_op.size_bytes,
        'versionsFound', greatest(v_op.versions_found, coalesce(p_versions_found, 0)),
        'versionsDeleted', greatest(v_op.versions_deleted, coalesce(p_versions_deleted, 0)),
        'deleteMarkersRemoved', greatest(v_op.delete_markers_removed, coalesce(p_delete_markers_removed, 0)),
        'cdnPurgeStatus', coalesce(nullif(p_cdn_purge_status, ''), v_op.cdn_purge_status)
      ),
      v_audit_summary
    );

    return jsonb_build_object(
      'ok', true,
      'idempotent', false,
      'operationId', v_op.id,
      'status', 'completed',
      'storageStatus', 'deleted'
    );
  end if;

  if v_outcome = 'cancelled' then
    -- Refuse cancelling if the storage object is already deleted
    if v_storage_status = 'deleted' then
      return jsonb_build_object(
        'ok', true,
        'idempotent', true,
        'operationId', v_op.id,
        'status', v_op.status,
        'storageStatus', 'deleted'
      );
    end if;

    update public.media_deletion_operations mdo
    set status = 'cancelled',
        error_message = pg_catalog.left(coalesce(p_error_message, 'Cancelled before storage deletion.'), 500),
        updated_at = v_now
    where mdo.id = v_op.id;

    if v_op.storage_object_id is not null then
      update public.storage_objects so
      set status = 'superseded',
          deletion_error = null,
          updated_at = v_now
      where so.id = v_op.storage_object_id
        and so.status = 'pending_delete';
    end if;

    return jsonb_build_object(
      'ok', true,
      'idempotent', false,
      'operationId', v_op.id,
      'status', 'cancelled',
      'storageStatus', 'superseded'
    );
  end if;

  -- Outcome = 'failed' — never mark deleted; never downgrade an already deleted row!
  if v_storage_status = 'deleted' then
    return jsonb_build_object(
      'ok', true,
      'idempotent', true,
      'operationId', v_op.id,
      'status', v_op.status,
      'storageStatus', 'deleted'
    );
  end if;

  update public.media_deletion_operations mdo
  set status = 'failed',
      versions_found = greatest(mdo.versions_found, coalesce(p_versions_found, 0)),
      versions_deleted = greatest(mdo.versions_deleted, coalesce(p_versions_deleted, 0)),
      delete_markers_removed = greatest(mdo.delete_markers_removed, coalesce(p_delete_markers_removed, 0)),
      cdn_purge_status = coalesce(nullif(p_cdn_purge_status, ''), mdo.cdn_purge_status),
      error_message = pg_catalog.left(coalesce(p_error_message, 'Storage deletion failed.'), 500),
      updated_at = v_now
  where mdo.id = v_op.id;

  if v_op.storage_object_id is not null then
    update public.storage_objects so
    set status = 'delete_failed',
        deletion_error = pg_catalog.left(coalesce(p_error_message, 'Storage deletion failed.'), 500),
        updated_at = v_now
    where so.id = v_op.storage_object_id
      and so.status in ('pending_delete', 'delete_failed');
  end if;

  insert into public.audit_logs (admin_id, admin_email, action, target, target_id, details, summary)
  values (
    p_actor_uid,
    coalesce(p_actor_email, ''),
    'media_version_delete_failed',
    'storage_objects',
    coalesce(v_op.storage_object_id::text, v_op.object_path),
    jsonb_build_object(
      'operationId', v_op.id,
      'storyId', v_op.story_id,
      'episodeId', v_op.episode_id,
      'category', v_op.category,
      'version', v_op.version,
      'error', pg_catalog.left(coalesce(p_error_message, 'Storage deletion failed.'), 300)
    ),
    pg_catalog.format('Failed to delete unused %s v%s', v_op.category, v_op.version)
  );

  return jsonb_build_object(
    'ok', true,
    'idempotent', false,
    'operationId', v_op.id,
    'status', 'failed',
    'storageStatus', 'delete_failed'
  );
end;
$$;

revoke all on function public.finalize_media_deletion_operation(
  uuid, text, uuid, text, integer, integer, integer, boolean, text, text, boolean
) from public, anon, authenticated;

grant execute on function public.finalize_media_deletion_operation(
  uuid, text, uuid, text, integer, integer, integer, boolean, text, text, boolean
) to service_role;

-- 12. DB-side exact storage usage analytics RPC (NO 2,000-row cap, NO creator quotas!)
--     Deduplicates shared object_path via DISTINCT ON, excludes 'deleted',
--     counts 'active', 'superseded', 'staged', 'pending_delete', 'delete_failed',
--     honestly tracks missing sizes & reconciliation flags, and derives ownership
--     authoritatively from stories.creator_owner_uid.
create or replace function public.get_storage_usage_summary(
  p_owner_uid uuid default null
)
returns jsonb
language sql
security definer
stable
set search_path = public, pg_temp
as $$
  with scoped as (
    select
      so.object_path,
      so.story_id,
      so.episode_id,
      coalesce(s.creator_owner_uid, so.owner_uid) as effective_owner_uid,
      so.category,
      so.size_bytes,
      so.status,
      coalesce(so.needs_reconciliation, false) as needs_reconciliation,
      so.updated_at,
      coalesce(s.title, so.story_id) as story_title,
      coalesce(e.title, 'Episode') as episode_title,
      e.episode_number,
      case so.status
        when 'active' then 7
        when 'pending_delete' then 6
        when 'delete_failed' then 5
        when 'staged' then 4
        when 'superseded' then 3
        when 'migrated' then 2
        when 'deleted' then 1
        else 0
      end as status_prio
    from public.storage_objects so
    left join public.stories s on s.id = so.story_id
    left join public.episodes e on e.id = so.episode_id
    where so.object_path is not null
      and pg_catalog.btrim(so.object_path) <> ''
      and (
        p_owner_uid is null
        or coalesce(s.creator_owner_uid, so.owner_uid) = p_owner_uid
      )
  ),
  deduped as (
    select distinct on (object_path)
      object_path,
      story_id,
      episode_id,
      effective_owner_uid,
      category,
      size_bytes,
      status,
      needs_reconciliation,
      story_title,
      episode_title,
      episode_number,
      (size_bytes is not null and size_bytes > 0) as has_valid_size,
      case when size_bytes is not null and size_bytes > 0 then size_bytes::bigint else 0::bigint end as eff_size
    from scoped
    order by object_path, status_prio desc, coalesce(size_bytes, 0) desc, updated_at desc
  ),
  non_deleted as (
    select * from deduped where status <> 'deleted'
  ),
  totals as (
    select
      coalesce(sum(eff_size) filter (where status = 'active' and category = 'audio'), 0)::bigint as active_audio_bytes,
      coalesce(sum(eff_size) filter (where status = 'active' and category = 'video'), 0)::bigint as active_video_bytes,
      coalesce(sum(eff_size) filter (where status = 'superseded' and category = 'audio'), 0)::bigint as archived_audio_bytes,
      coalesce(sum(eff_size) filter (where status = 'superseded' and category = 'video'), 0)::bigint as archived_video_bytes,
      coalesce(sum(eff_size) filter (where status = 'staged'), 0)::bigint as staged_bytes,
      coalesce(sum(eff_size) filter (
        where (status in ('active', 'superseded') and category not in ('audio', 'video'))
           or status = 'migrated'
      ), 0)::bigint as other_media_bytes,
      coalesce(sum(eff_size) filter (where status in ('pending_delete', 'delete_failed')), 0)::bigint as pending_deletion_bytes,
      coalesce(sum(eff_size), 0)::bigint as total_used_bytes,
      count(*) filter (where status = 'active')::int as active_file_count,
      count(*) filter (where status = 'superseded')::int as archived_file_count,
      count(*) filter (where status = 'staged')::int as staged_file_count,
      count(*) filter (where status in ('pending_delete', 'delete_failed'))::int as pending_deletion_count,
      count(*) filter (where not has_valid_size)::int as missing_size_count,
      count(*) filter (where needs_reconciliation)::int as needs_reconciliation_count
    from non_deleted
  ),
  deleted_stat as (
    select
      count(*) filter (where status = 'deleted')::int as deleted_excluded_count,
      count(*)::int as distinct_object_count
    from deduped
  ),
  by_story as (
    select
      story_id,
      max(story_title) as story_title,
      (array_agg(effective_owner_uid::text))[1] as owner_uid,
      coalesce(sum(eff_size) filter (where status = 'active'), 0)::bigint as active_bytes,
      coalesce(sum(eff_size) filter (where status = 'superseded'), 0)::bigint as archived_bytes,
      coalesce(sum(eff_size) filter (where status = 'staged'), 0)::bigint as staged_bytes,
      coalesce(sum(eff_size) filter (where status in ('pending_delete', 'delete_failed')), 0)::bigint as pending_deletion_bytes,
      coalesce(sum(eff_size), 0)::bigint as total_bytes,
      count(*)::int as file_count,
      count(*) filter (where status = 'active')::int as active_count,
      count(*) filter (where status = 'superseded')::int as archived_count,
      count(*) filter (where not has_valid_size)::int as missing_size_count
    from non_deleted
    group by story_id
    order by total_bytes desc, story_id asc
  ),
  by_episode as (
    select
      story_id,
      episode_id,
      max(episode_number) as episode_number,
      max(episode_title) as episode_title,
      coalesce(sum(eff_size) filter (where status = 'active' and category = 'audio'), 0)::bigint as active_audio_bytes,
      coalesce(sum(eff_size) filter (where status = 'active' and category = 'video'), 0)::bigint as active_video_bytes,
      coalesce(sum(eff_size) filter (where status = 'superseded' and category = 'audio'), 0)::bigint as archived_audio_bytes,
      coalesce(sum(eff_size) filter (where status = 'superseded' and category = 'video'), 0)::bigint as archived_video_bytes,
      coalesce(sum(eff_size) filter (where status = 'staged'), 0)::bigint as staged_bytes,
      coalesce(sum(eff_size) filter (where status in ('pending_delete', 'delete_failed')), 0)::bigint as pending_deletion_bytes,
      coalesce(sum(eff_size), 0)::bigint as total_bytes,
      count(*)::int as file_count,
      count(*) filter (where not has_valid_size)::int as missing_size_count
    from non_deleted
    where episode_id is not null
    group by story_id, episode_id
    order by coalesce(max(episode_number), 999999) asc, total_bytes desc
  ),
  by_creator as (
    select
      coalesce(nd.effective_owner_uid::text, 'unknown') as owner_uid,
      coalesce(
        nullif(pg_catalog.btrim(p.display_name), ''),
        nullif(pg_catalog.btrim(p.user_code), ''),
        nullif(split_part(coalesce(p.email, ''), '@', 1), ''),
        case when nd.effective_owner_uid is null then 'Unassigned' else pg_catalog.left(nd.effective_owner_uid::text, 8) end
      ) as owner_label,
      coalesce(sum(nd.eff_size) filter (where nd.status = 'active'), 0)::bigint as active_bytes,
      coalesce(sum(nd.eff_size) filter (where nd.status = 'superseded'), 0)::bigint as archived_bytes,
      coalesce(sum(nd.eff_size) filter (where nd.status = 'staged'), 0)::bigint as staged_bytes,
      coalesce(sum(nd.eff_size) filter (where nd.status in ('pending_delete', 'delete_failed')), 0)::bigint as pending_deletion_bytes,
      coalesce(sum(nd.eff_size), 0)::bigint as total_bytes,
      coalesce(sum(nd.eff_size) filter (where nd.category = 'audio'), 0)::bigint as audio_bytes,
      coalesce(sum(nd.eff_size) filter (where nd.category = 'video'), 0)::bigint as video_bytes,
      coalesce(sum(nd.eff_size) filter (where nd.category not in ('audio', 'video')), 0)::bigint as other_bytes,
      count(distinct nd.story_id)::int as story_count,
      count(*)::int as file_count,
      count(*) filter (where not nd.has_valid_size)::int as missing_size_count
    from non_deleted nd
    left join public.profiles p on p.id = nd.effective_owner_uid
    where p_owner_uid is null
    group by nd.effective_owner_uid, p.display_name, p.user_code, p.email
    order by total_bytes desc
  )
  select jsonb_build_object(
    'activeAudioBytes', t.active_audio_bytes,
    'activeVideoBytes', t.active_video_bytes,
    'archivedAudioBytes', t.archived_audio_bytes,
    'archivedVideoBytes', t.archived_video_bytes,
    'stagedBytes', t.staged_bytes,
    'otherMediaBytes', t.other_media_bytes,
    'totalUsedBytes', t.total_used_bytes,
    'reclaimableArchivedBytes', (t.archived_audio_bytes + t.archived_video_bytes + t.staged_bytes),
    'pendingDeletionBytes', t.pending_deletion_bytes,
    'activeFileCount', t.active_file_count,
    'archivedFileCount', t.archived_file_count,
    'stagedFileCount', t.staged_file_count,
    'pendingDeletionCount', t.pending_deletion_count,
    'deletedExcludedCount', ds.deleted_excluded_count,
    'missingSizeCount', t.missing_size_count,
    'needsReconciliationCount', t.needs_reconciliation_count,
    'distinctObjectCount', ds.distinct_object_count,
    'byStory', coalesce((
      select jsonb_agg(jsonb_build_object(
        'storyId', bs.story_id,
        'storyTitle', bs.story_title,
        'ownerUid', bs.owner_uid,
        'activeBytes', bs.active_bytes,
        'archivedBytes', bs.archived_bytes,
        'stagedBytes', bs.staged_bytes,
        'pendingDeletionBytes', bs.pending_deletion_bytes,
        'totalBytes', bs.total_bytes,
        'fileCount', bs.file_count,
        'activeCount', bs.active_count,
        'archivedCount', bs.archived_count,
        'missingSizeCount', bs.missing_size_count
      )) from by_story bs
    ), '[]'::jsonb),
    'byEpisode', coalesce((
      select jsonb_agg(jsonb_build_object(
        'storyId', be.story_id,
        'episodeId', be.episode_id,
        'episodeNumber', be.episode_number,
        'episodeTitle', be.episode_title,
        'activeAudioBytes', be.active_audio_bytes,
        'activeVideoBytes', be.active_video_bytes,
        'archivedAudioBytes', be.archived_audio_bytes,
        'archivedVideoBytes', be.archived_video_bytes,
        'stagedBytes', be.staged_bytes,
        'pendingDeletionBytes', be.pending_deletion_bytes,
        'totalBytes', be.total_bytes,
        'fileCount', be.file_count,
        'missingSizeCount', be.missing_size_count
      )) from by_episode be
    ), '[]'::jsonb),
    'byCreator', coalesce((
      select jsonb_agg(jsonb_build_object(
        'ownerUid', bc.owner_uid,
        'ownerLabel', bc.owner_label,
        'activeBytes', bc.active_bytes,
        'archivedBytes', bc.archived_bytes,
        'stagedBytes', bc.staged_bytes,
        'pendingDeletionBytes', bc.pending_deletion_bytes,
        'totalBytes', bc.total_bytes,
        'audioBytes', bc.audio_bytes,
        'videoBytes', bc.video_bytes,
        'otherBytes', bc.other_bytes,
        'storyCount', bc.story_count,
        'fileCount', bc.file_count,
        'missingSizeCount', bc.missing_size_count
      )) from by_creator bc
    ), '[]'::jsonb)
  )
  from totals t cross join deleted_stat ds;
$$;

revoke all on function public.get_storage_usage_summary(uuid) from public, anon, authenticated;
grant execute on function public.get_storage_usage_summary(uuid) to service_role;

-- 13. True DB-level paginated Media Manager listing RPC (no 1,500-row cap!)
create or replace function public.list_managed_storage_objects_page(
  p_owner_uid uuid default null,
  p_story_id text default null,
  p_episode_id text default null,
  p_category text default null,
  p_status text default null,
  p_search text default null,
  p_sort text default 'newest',
  p_page integer default 1,
  p_page_size integer default 25
)
returns jsonb
language plpgsql
security definer
stable
set search_path = public, pg_temp
as $$
declare
  v_page integer := greatest(1, coalesce(p_page, 1));
  v_page_size integer := least(100, greatest(5, coalesce(p_page_size, 25)));
  v_offset integer := (v_page - 1) * v_page_size;
  v_cat text := nullif(pg_catalog.lower(pg_catalog.btrim(coalesce(p_category, ''))), '');
  v_status text := nullif(pg_catalog.lower(pg_catalog.btrim(coalesce(p_status, ''))), '');
  v_search text := nullif(pg_catalog.lower(pg_catalog.btrim(coalesce(p_search, ''))), '');
  v_sort text := pg_catalog.lower(pg_catalog.btrim(coalesce(p_sort, 'newest')));
  v_total_items integer := 0;
  v_items jsonb := '[]'::jsonb;
  v_stories jsonb := '[]'::jsonb;
begin
  if v_cat = 'all' then v_cat := null; end if;
  if v_status = 'all' then v_status := null; end if;

  with base as (
    select
      so.id,
      so.object_path,
      so.story_id,
      so.episode_id,
      coalesce(s.creator_owner_uid, so.owner_uid) as owner_uid,
      so.uploaded_by_uid,
      so.category,
      so.mime_type,
      so.size_bytes,
      so.duration_sec,
      so.original_file_name,
      so.version,
      so.status,
      so.deletion_error,
      so.deletion_attempts,
      coalesce(so.needs_reconciliation, false) as needs_reconciliation,
      so.reconciliation_note,
      so.created_at,
      so.updated_at,
      so.last_restored_at,
      coalesce(s.title, 'Untitled Story') as story_title,
      coalesce(s.title_hi, coalesce(s.title, '')) as story_title_hi,
      e.episode_number,
      e.title as episode_title,
      e.title_hi as episode_title_hi,
      coalesce(
        nullif(pg_catalog.btrim(p.display_name), ''),
        nullif(pg_catalog.btrim(p.user_code), ''),
        nullif(split_part(coalesce(p.email, ''), '@', 1), ''),
        'Creator'
      ) as owner_label,
      (
        exists (
          select 1 from public.episodes er
          where coalesce(er.media_ref->>'id', '') = so.object_path
             or coalesce(er.audio_ref->>'id', '') = so.object_path
             or coalesce(er.video_media_ref->>'id', '') = so.object_path
        )
        or exists (
          select 1 from public.stories sr
          where coalesce(to_jsonb(sr)->>'cover_url', '') = so.object_path
             or coalesce(to_jsonb(sr)->>'backdrop_url', '') = so.object_path
             or coalesce(to_jsonb(sr)->'trailer_media_ref'->>'id', '') = so.object_path
        )
      ) as is_referenced
    from public.storage_objects so
    left join public.stories s on s.id = so.story_id
    left join public.episodes e on e.id = so.episode_id
    left join public.profiles p on p.id = coalesce(s.creator_owner_uid, so.owner_uid)
    where so.status <> 'deleted'
      and (p_owner_uid is null or coalesce(s.creator_owner_uid, so.owner_uid) = p_owner_uid)
      and (nullif(pg_catalog.btrim(coalesce(p_story_id, '')), '') is null or so.story_id = pg_catalog.btrim(p_story_id))
      and (nullif(pg_catalog.btrim(coalesce(p_episode_id, '')), '') is null or so.episode_id = pg_catalog.btrim(p_episode_id))
      and (v_cat is null or so.category = v_cat)
      and (
        v_status is null
        or (v_status = 'archived' and so.status = 'superseded')
        or (v_status = 'unassigned' and so.episode_id is null and so.status in ('staged', 'superseded', 'delete_failed'))
        or (v_status not in ('archived', 'unassigned') and so.status = v_status)
      )
      and (
        v_search is null
        or pg_catalog.strpos(pg_catalog.lower(coalesce(so.original_file_name, '')), v_search) > 0
        or pg_catalog.strpos(pg_catalog.lower(coalesce(s.title, '')), v_search) > 0
        or pg_catalog.strpos(pg_catalog.lower(coalesce(s.title_hi, '')), v_search) > 0
        or pg_catalog.strpos(pg_catalog.lower(coalesce(e.title, '')), v_search) > 0
        or pg_catalog.strpos(pg_catalog.lower(coalesce(e.title_hi, '')), v_search) > 0
        or pg_catalog.strpos(pg_catalog.lower('v' || so.version::text), v_search) > 0
        or pg_catalog.strpos(pg_catalog.lower(so.category), v_search) > 0
      )
  )
  select count(*)::int into v_total_items from base;

  with base as (
    select
      so.id,
      so.object_path,
      so.story_id,
      so.episode_id,
      coalesce(s.creator_owner_uid, so.owner_uid) as owner_uid,
      so.uploaded_by_uid,
      so.category,
      so.mime_type,
      so.size_bytes,
      so.duration_sec,
      so.original_file_name,
      so.version,
      so.status,
      so.deletion_error,
      so.deletion_attempts,
      coalesce(so.needs_reconciliation, false) as needs_reconciliation,
      so.reconciliation_note,
      so.created_at,
      so.updated_at,
      so.last_restored_at,
      coalesce(s.title, 'Untitled Story') as story_title,
      coalesce(s.title_hi, coalesce(s.title, '')) as story_title_hi,
      e.episode_number,
      e.title as episode_title,
      e.title_hi as episode_title_hi,
      coalesce(
        nullif(pg_catalog.btrim(p.display_name), ''),
        nullif(pg_catalog.btrim(p.user_code), ''),
        nullif(split_part(coalesce(p.email, ''), '@', 1), ''),
        'Creator'
      ) as owner_label,
      (
        exists (
          select 1 from public.episodes er
          where coalesce(er.media_ref->>'id', '') = so.object_path
             or coalesce(er.audio_ref->>'id', '') = so.object_path
             or coalesce(er.video_media_ref->>'id', '') = so.object_path
        )
        or exists (
          select 1 from public.stories sr
          where coalesce(to_jsonb(sr)->>'cover_url', '') = so.object_path
             or coalesce(to_jsonb(sr)->>'backdrop_url', '') = so.object_path
             or coalesce(to_jsonb(sr)->'trailer_media_ref'->>'id', '') = so.object_path
        )
      ) as is_referenced
    from public.storage_objects so
    left join public.stories s on s.id = so.story_id
    left join public.episodes e on e.id = so.episode_id
    left join public.profiles p on p.id = coalesce(s.creator_owner_uid, so.owner_uid)
    where so.status <> 'deleted'
      and (p_owner_uid is null or coalesce(s.creator_owner_uid, so.owner_uid) = p_owner_uid)
      and (nullif(pg_catalog.btrim(coalesce(p_story_id, '')), '') is null or so.story_id = pg_catalog.btrim(p_story_id))
      and (nullif(pg_catalog.btrim(coalesce(p_episode_id, '')), '') is null or so.episode_id = pg_catalog.btrim(p_episode_id))
      and (v_cat is null or so.category = v_cat)
      and (
        v_status is null
        or (v_status = 'archived' and so.status = 'superseded')
        or (v_status = 'unassigned' and so.episode_id is null and so.status in ('staged', 'superseded', 'delete_failed'))
        or (v_status not in ('archived', 'unassigned') and so.status = v_status)
      )
      and (
        v_search is null
        or pg_catalog.strpos(pg_catalog.lower(coalesce(so.original_file_name, '')), v_search) > 0
        or pg_catalog.strpos(pg_catalog.lower(coalesce(s.title, '')), v_search) > 0
        or pg_catalog.strpos(pg_catalog.lower(coalesce(s.title_hi, '')), v_search) > 0
        or pg_catalog.strpos(pg_catalog.lower(coalesce(e.title, '')), v_search) > 0
        or pg_catalog.strpos(pg_catalog.lower(coalesce(e.title_hi, '')), v_search) > 0
        or pg_catalog.strpos(pg_catalog.lower('v' || so.version::text), v_search) > 0
        or pg_catalog.strpos(pg_catalog.lower(so.category), v_search) > 0
      )
  ),
  paged as (
    select *
    from base
    order by
      case when v_sort = 'oldest' then extract(epoch from coalesce(created_at, updated_at)) end asc nulls last,
      case when v_sort = 'version' then version end desc nulls last,
      case when v_sort = 'size' then coalesce(size_bytes, -1) end desc nulls last,
      extract(epoch from coalesce(updated_at, created_at)) desc nulls last,
      id desc
    limit v_page_size offset v_offset
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', pg.id,
    'objectPath', pg.object_path,
    'storyId', pg.story_id,
    'storyTitle', pg.story_title,
    'storyTitleHi', pg.story_title_hi,
    'episodeId', pg.episode_id,
    'episodeNumber', pg.episode_number,
    'episodeTitle', pg.episode_title,
    'episodeTitleHi', pg.episode_title_hi,
    'ownerUid', pg.owner_uid,
    'uploadedByUid', pg.uploaded_by_uid,
    'ownerLabel', pg.owner_label,
    'category', pg.category,
    'mimeType', pg.mime_type,
    'originalFileName', pg.original_file_name,
    'version', pg.version,
    'sizeBytes', pg.size_bytes,
    'durationSec', pg.duration_sec,
    'status', pg.status,
    'isReferenced', pg.is_referenced,
    'needsReconciliation', pg.needs_reconciliation,
    'reconciliationNote', pg.reconciliation_note,
    'deletionError', pg.deletion_error,
    'deletionAttempts', pg.deletion_attempts,
    'createdAt', pg.created_at,
    'updatedAt', pg.updated_at,
    'lastRestoredAt', pg.last_restored_at
  )), '[]'::jsonb)
  into v_items
  from paged pg;

  -- Aggregated story/episode virtual folder counts (never truncated to 1,500 rows)
  with story_agg as (
    select
      s.id,
      coalesce(s.title, 'Untitled Story') as title,
      coalesce(s.title_hi, coalesce(s.title, '')) as title_hi,
      s.creator_owner_uid as owner_uid,
      coalesce(
        nullif(pg_catalog.btrim(p.display_name), ''),
        nullif(pg_catalog.btrim(p.user_code), ''),
        nullif(split_part(coalesce(p.email, ''), '@', 1), ''),
        'Creator'
      ) as owner_label,
      count(distinct so.id) filter (where so.status <> 'deleted')::int as file_count,
      count(distinct so.id) filter (where so.status = 'superseded')::int as archived_count,
      coalesce(sum(case when so.size_bytes > 0 and so.status <> 'deleted' then so.size_bytes else 0 end), 0)::bigint as total_bytes
    from public.stories s
    left join public.storage_objects so on so.story_id = s.id and so.status <> 'deleted'
    left join public.profiles p on p.id = s.creator_owner_uid
    where (p_owner_uid is null or s.creator_owner_uid = p_owner_uid)
      and (not coalesce(s.is_deleted, false) or so.id is not null)
    group by s.id, s.title, s.title_hi, s.creator_owner_uid, p.display_name, p.user_code, p.email
    order by file_count desc, s.title asc
    limit 200
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', sa.id,
    'title', sa.title,
    'titleHi', sa.title_hi,
    'ownerUid', sa.owner_uid,
    'ownerLabel', sa.owner_label,
    'fileCount', sa.file_count,
    'archivedCount', sa.archived_count,
    'totalBytes', sa.total_bytes,
    'episodeCount', (select count(*)::int from public.episodes ep where ep.story_id = sa.id and not coalesce(ep.is_deleted, false)),
    'episodes', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', ep.id,
        'episodeNumber', ep.episode_number,
        'title', coalesce(ep.title, 'Untitled Episode'),
        'titleHi', coalesce(ep.title_hi, coalesce(ep.title, '')),
        'durationSec', coalesce(ep.duration_sec, 0),
        'audioDurationSec', ep.audio_duration_sec,
        'videoDurationSec', ep.video_duration_sec,
        'audioMediaRevision', ep.audio_media_revision,
        'videoMediaRevision', ep.video_media_revision,
        'audioCount', (select count(*)::int from public.storage_objects s1 where s1.episode_id = ep.id and s1.category = 'audio' and s1.status <> 'deleted'),
        'videoCount', (select count(*)::int from public.storage_objects s2 where s2.episode_id = ep.id and s2.category = 'video' and s2.status <> 'deleted'),
        'archivedCount', (select count(*)::int from public.storage_objects s3 where s3.episode_id = ep.id and s3.status = 'superseded'),
        'totalBytes', coalesce((select sum(case when s4.size_bytes > 0 then s4.size_bytes else 0 end)::bigint from public.storage_objects s4 where s4.episode_id = ep.id and s4.status <> 'deleted'), 0)
      ) order by ep.episode_number asc)
      from public.episodes ep
      where ep.story_id = sa.id and not coalesce(ep.is_deleted, false)
    ), '[]'::jsonb)
  )), '[]'::jsonb)
  into v_stories
  from story_agg sa;

  return jsonb_build_object(
    'ok', true,
    'items', v_items,
    'stories', v_stories,
    'pagination', jsonb_build_object(
      'page', v_page,
      'pageSize', v_page_size,
      'totalItems', v_total_items,
      'totalPages', greatest(1, ceil(v_total_items::numeric / v_page_size::numeric)::int)
    )
  );
end;
$$;

revoke all on function public.list_managed_storage_objects_page(
  uuid, text, text, text, text, text, text, integer, integer
) from public, anon, authenticated;

grant execute on function public.list_managed_storage_objects_page(
  uuid, text, text, text, text, text, text, integer, integer
) to service_role;

-- 14. DB-side inconsistency detection RPC (scans full dataset accurately in SQL)
create or replace function public.get_storage_reconciliation_issues()
returns jsonb
language sql
security definer
stable
set search_path = public, pg_temp
as $$
  with multi_active as (
    select
      pg_catalog.regexp_replace(so.object_path, '[^/]+$', '') as slot_dir,
      min(so.story_id) as story_id,
      min(so.episode_id) as episode_id,
      count(*)::int as cnt
    from public.storage_objects so
    where so.status = 'active'
    group by pg_catalog.regexp_replace(so.object_path, '[^/]+$', '')
    having count(*) > 1
  ),
  issues as (
    select
      'multiple_active_in_slot'::text as code,
      'error'::text as severity,
      null::text as storage_object_id,
      story_id,
      episode_id,
      slot_dir as object_path,
      pg_catalog.format('Detected %s active records inside the same media slot.', cnt) as message
    from multi_active

    union all

    select
      'missing_size_metadata',
      'warning',
      so.id::text,
      so.story_id,
      so.episode_id,
      so.object_path,
      'Size metadata is missing or zero for this media record.'
    from public.storage_objects so
    where so.status <> 'deleted'
      and (so.size_bytes is null or so.size_bytes <= 0)
    limit 200
  ),
  more_issues as (
    select
      'failed_delete_operation'::text as code,
      'error'::text as severity,
      so.id::text as storage_object_id,
      so.story_id,
      so.episode_id,
      so.object_path,
      coalesce(so.deletion_error, 'A manual permanent deletion failed and needs retry.') as message
    from public.storage_objects so
    where so.status = 'delete_failed'

    union all

    select
      'stale_pending_delete',
      'warning',
      so.id::text,
      so.story_id,
      so.episode_id,
      so.object_path,
      'Deletion operation has been pending longer than expected; retry to finalize safely.'
    from public.storage_objects so
    where so.status = 'pending_delete'
      and so.updated_at < pg_catalog.now() - interval '15 minutes'

    union all

    select
      'needs_reconciliation',
      'warning',
      so.id::text,
      so.story_id,
      so.episode_id,
      so.object_path,
      coalesce(so.reconciliation_note, 'Upload requires manual episode association reconciliation.')
    from public.storage_objects so
    where coalesce(so.needs_reconciliation, false) = true
      and so.status <> 'deleted'

    union all

    select
      'episode_ref_missing_from_registry',
      'warning',
      null::text,
      e.story_id,
      e.id,
      r.obj_path,
      'Episode references a storage path not present in storage_objects metadata.'
    from public.episodes e
    cross join lateral (
      values
        (e.audio_ref->>'id'),
        (e.video_media_ref->>'id'),
        (e.media_ref->>'id')
    ) as r(obj_path)
    where coalesce(e.is_deleted, false) = false
      and r.obj_path is not null
      and pg_catalog.strpos(r.obj_path, 'Dhruv-Tales/') = 1
      and not exists (
        select 1 from public.storage_objects so where so.object_path = r.obj_path
      )
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'code', u.code,
    'severity', u.severity,
    'storageObjectId', u.storage_object_id,
    'storyId', u.story_id,
    'episodeId', u.episode_id,
    'objectPath', u.object_path,
    'message', u.message
  )), '[]'::jsonb)
  from (
    select * from issues
    union all
    select * from more_issues
  ) u;
$$;

revoke all on function public.get_storage_reconciliation_issues() from public, anon, authenticated;
grant execute on function public.get_storage_reconciliation_issues() to service_role;

-- 15. Admin-only RPC: Manually reconcile an unresolved/unlinked historical media object
--     to a specific same-story episode & matching slot WITHOUT auto-activating archived media.
create or replace function public.manually_reconcile_storage_object(
  p_storage_object_id uuid,
  p_episode_id text,
  p_slot text,
  p_actor_uid uuid,
  p_actor_email text default '',
  p_actor_is_admin boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_obj public.storage_objects%rowtype;
  v_ep public.episodes%rowtype;
  v_story_owner_uid uuid;
  v_episode_id text := pg_catalog.btrim(coalesce(p_episode_id, ''));
  v_slot text := pg_catalog.lower(pg_catalog.btrim(coalesce(p_slot, '')));
  v_lower_path text;
  v_actor_role text := '';
  v_actor_banned boolean := false;
  v_actor_disabled boolean := false;
  v_now timestamptz := pg_catalog.now();
begin
  if p_storage_object_id is null or v_episode_id = '' or p_actor_uid is null then
    raise exception 'DT_INVALID:invalid_request:storageObjectId, episodeId, and actorUid are required.';
  end if;
  if not coalesce(p_actor_is_admin, false) then
    raise exception 'DT_FORBIDDEN:admin_required:Only Admins can manually reconcile unresolved media associations.';
  end if;
  if v_slot not in ('audio', 'video') then
    raise exception 'DT_INVALID:invalid_slot:slot must be audio or video.';
  end if;

  select coalesce(p.role, ''), coalesce(p.banned, false), coalesce(p.is_disabled, false)
    into v_actor_role, v_actor_banned, v_actor_disabled
  from public.profiles p
  where p.id = p_actor_uid;

  if v_actor_role <> 'admin' or v_actor_banned or v_actor_disabled then
    raise exception 'DT_FORBIDDEN:admin_required:Active Admin account required to reconcile media associations.';
  end if;

  select *
    into v_obj
  from public.storage_objects so
  where so.id = p_storage_object_id
  for update;

  if not found then
    raise exception 'DT_NOT_FOUND:object_not_found:Media record not found.';
  end if;

  if v_obj.status in ('active', 'deleted', 'pending_delete') then
    raise exception 'DT_CONFLICT:object_not_reconcilable:Active, deleted, or pending-delete media records cannot be manually reassigned (status: %).', v_obj.status;
  end if;

  if v_obj.category is distinct from v_slot then
    raise exception 'DT_CONFLICT:slot_category_mismatch:Media category (%) does not match selected slot (%).', v_obj.category, v_slot;
  end if;

  v_lower_path := pg_catalog.lower(v_obj.object_path);
  if pg_catalog.strpos(v_lower_path, '/demo/') > 0
     or pg_catalog.strpos(v_lower_path, '/cover/') > 0
     or pg_catalog.strpos(v_lower_path, '/trailer/') > 0
     or pg_catalog.strpos(v_lower_path, '_trailer/') > 0
  then
    raise exception 'DT_CONFLICT:unsupported_slot:Demo, cover, and trailer files cannot be reconciled to episode slots.';
  end if;
  if v_slot = 'audio' and pg_catalog.strpos(v_lower_path, '/video/') > 0 then
    raise exception 'DT_CONFLICT:slot_directory_mismatch:File path belongs to a video slot, not audio.';
  end if;
  if v_slot = 'video' and pg_catalog.strpos(v_lower_path, '/audio/') > 0 then
    raise exception 'DT_CONFLICT:slot_directory_mismatch:File path belongs to an audio slot, not video.';
  end if;

  select *
    into v_ep
  from public.episodes e
  where e.id = v_episode_id
  for update;

  if not found or coalesce(v_ep.is_deleted, false) then
    raise exception 'DT_NOT_FOUND:episode_not_found:Target episode does not exist or is deleted.';
  end if;

  if v_ep.story_id is distinct from v_obj.story_id then
    raise exception 'DT_CONFLICT:episode_story_mismatch:Target episode belongs to a different story than the media object.';
  end if;

  select s.creator_owner_uid
    into v_story_owner_uid
  from public.stories s
  where s.id = v_obj.story_id;

  -- Explicitly link episode_id and clear reconciliation flag WITHOUT activating archived media
  update public.storage_objects so
  set episode_id = v_episode_id,
      owner_uid = coalesce(v_story_owner_uid, so.owner_uid),
      needs_reconciliation = false,
      reconciliation_note = null,
      updated_at = v_now
  where so.id = v_obj.id;

  insert into public.audit_logs (
    admin_id, admin_email, action, target, target_id, details, summary
  )
  values (
    p_actor_uid,
    coalesce(p_actor_email, ''),
    'media_manual_reconcile',
    'storage_objects',
    v_obj.id::text,
    jsonb_build_object(
      'storyId', v_obj.story_id,
      'previousEpisodeId', v_obj.episode_id,
      'episodeId', v_episode_id,
      'slot', v_slot,
      'statusPreserved', v_obj.status,
      'version', v_obj.version,
      'objectPath', v_obj.object_path
    ),
    pg_catalog.format(
      'Manually reconciled %s v%s to episode %s (status kept %s)',
      v_slot, v_obj.version, v_episode_id, v_obj.status
    )
  );

  return jsonb_build_object(
    'ok', true,
    'storageObjectId', v_obj.id,
    'storyId', v_obj.story_id,
    'episodeId', v_episode_id,
    'slot', v_slot,
    'status', v_obj.status,
    'activated', false
  );
end;
$$;

revoke all on function public.manually_reconcile_storage_object(
  uuid, text, text, uuid, text, boolean
) from public, anon, authenticated;

grant execute on function public.manually_reconcile_storage_object(
  uuid, text, text, uuid, text, boolean
) to service_role;

-- 16. Authorized RPC: Persist verified duration metadata onto a storage object
--     (and onto its linked episode if that object is currently active in that slot).
create or replace function public.update_storage_object_duration(
  p_storage_object_id uuid,
  p_duration_sec integer,
  p_actor_uid uuid,
  p_actor_is_admin boolean default false,
  p_force boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_obj public.storage_objects%rowtype;
  v_story_owner_uid uuid;
  v_dur integer := case
    when p_duration_sec is not null and p_duration_sec > 0 and p_duration_sec <= 86400 then p_duration_sec
    else null
  end;
  v_actor_banned boolean := false;
  v_actor_disabled boolean := false;
  v_ep_updated boolean := false;
  v_now timestamptz := pg_catalog.now();
begin
  if p_storage_object_id is null or p_actor_uid is null or v_dur is null then
    raise exception 'DT_INVALID:invalid_request:storageObjectId, actorUid, and valid durationSec (1..86400) are required.';
  end if;

  select coalesce(p.banned, false), coalesce(p.is_disabled, false)
    into v_actor_banned, v_actor_disabled
  from public.profiles p
  where p.id = p_actor_uid;

  if v_actor_banned or v_actor_disabled then
    raise exception 'DT_FORBIDDEN:account_suspended:Suspended or disabled accounts cannot update media metadata.';
  end if;

  select *
    into v_obj
  from public.storage_objects so
  where so.id = p_storage_object_id
  for update;

  if not found then
    raise exception 'DT_NOT_FOUND:object_not_found:Media record not found.';
  end if;

  if v_obj.status = 'deleted' then
    raise exception 'DT_CONFLICT:object_deleted:Cannot update duration for a deleted media record.';
  end if;

  select s.creator_owner_uid
    into v_story_owner_uid
  from public.stories s
  where s.id = v_obj.story_id;

  if not coalesce(p_actor_is_admin, false) and v_story_owner_uid is distinct from p_actor_uid then
    raise exception 'DT_FORBIDDEN:not_owner:You can only update metadata for stories you currently own.';
  end if;

  if v_obj.duration_sec is not null and not coalesce(p_force, false) then
    return jsonb_build_object(
      'ok', true,
      'updated', false,
      'storageObjectId', v_obj.id,
      'durationSec', v_obj.duration_sec,
      'episodeUpdated', false
    );
  end if;

  update public.storage_objects so
  set duration_sec = v_dur,
      updated_at = v_now
  where so.id = v_obj.id;

  if v_obj.status = 'active' and v_obj.episode_id is not null then
    if v_obj.category = 'audio' then
      update public.episodes e
      set audio_duration_sec = v_dur,
          duration_sec = v_dur,
          updated_at = v_now
      where e.id = v_obj.episode_id
        and e.story_id = v_obj.story_id
        and coalesce(e.audio_ref->>'id', '') = v_obj.object_path;
      v_ep_updated := found;
    elsif v_obj.category = 'video' then
      update public.episodes e
      set video_duration_sec = v_dur,
          duration_sec = case when e.audio_duration_sec is null then v_dur else e.duration_sec end,
          updated_at = v_now
      where e.id = v_obj.episode_id
        and e.story_id = v_obj.story_id
        and coalesce(e.video_media_ref->>'id', '') = v_obj.object_path;
      v_ep_updated := found;
    end if;
  end if;

  return jsonb_build_object(
    'ok', true,
    'updated', true,
    'storageObjectId', v_obj.id,
    'durationSec', v_dur,
    'episodeUpdated', v_ep_updated
  );
end;
$$;

revoke all on function public.update_storage_object_duration(
  uuid, integer, uuid, boolean, boolean
) from public, anon, authenticated;

grant execute on function public.update_storage_object_duration(
  uuid, integer, uuid, boolean, boolean
) to service_role;
