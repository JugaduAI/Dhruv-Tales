-- =============================================================================
-- Dhruv Tales — Phase 3.2: Atomic Media Confirmation RPC
-- Migration: 20261229143700_phase3_2_atomic_media_confirmation.sql
--
-- Additive and idempotent ONLY.
-- Does NOT modify, truncate, or delete any existing stories, episodes,
-- storage_objects rows, storage paths, episode counts, wallets, or audit logs.
--
-- Purpose:
--   Provides public.confirm_storage_object_upload(...) so confirm-upload can
--   atomically serialize slot confirmations (including first-upload races),
--   recheck the currently active committed version under a transaction-scoped
--   advisory lock, preserve server-verified ordering and stale-completion
--   protection, enforce idempotency on duplicate/lost-response retries,
--   insert the new verified object row, supersede older active rows strictly
--   within the exact same slot folder, and optionally update public.episodes
--   media references inside the SAME PostgreSQL transaction.
--
-- Security:
--   - SECURITY DEFINER with fixed search_path = public, pg_temp.
--   - All tables and functions explicitly schema-qualified.
--   - Zero dynamic SQL (EXECUTE).
--   - Execution revoked from PUBLIC, anon, authenticated; granted strictly to
--     service_role (trusted server-side backend).
--   - Existing RLS policies on storage_objects, stories, and episodes remain
--     completely unchanged.
--
-- Rollback script:
--   supabase/rollback/20261229143700_phase3_2_atomic_media_confirmation_rollback.sql
--
-- Run manually in the Supabase SQL Editor (do NOT execute automatically).
-- =============================================================================

-- 1. Idempotently ensure storage_objects status CHECK permits 'superseded'.
do $$
begin
  if exists (
    select 1
    from information_schema.tables
    where table_schema = 'public'
      and table_name = 'storage_objects'
  ) then
    alter table public.storage_objects
      drop constraint if exists storage_objects_status_check;
    alter table public.storage_objects
      add constraint storage_objects_status_check
      check (status in ('active', 'superseded', 'deleted', 'migrated'));
  end if;
end $$;

-- 2. Helpful non-unique composite index to accelerate exact slot active lookups
--    and supersede updates (does not fail if pre-existing duplicate active rows
--    exist in legacy testing data).
create index if not exists idx_storage_objects_status_path_prefix
  on public.storage_objects (status, object_path text_pattern_ops);

-- 3. Atomic, slot-serialized media confirmation RPC.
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
  p_sync_media_ref boolean default false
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
  v_now timestamptz := pg_catalog.now();
begin
  -- Strict input validation (defense-in-depth alongside server-side handler)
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

  -- Derive canonical single-slot directory prefix directly from object_path
  -- so callers can never supply a wider prefix to supersede unrelated slots.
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

  -- Verify parent story exists
  if not exists (
    select 1 from public.stories s where s.id = v_story_id
  ) then
    raise exception 'DT_NOT_FOUND:story_not_found:Story does not exist.';
  end if;

  -- If episode_id is provided, prevent cross-story binding.
  -- Allow an unsaved draft episode_id only when p_sync_media_ref is false.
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

  -- Escape LIKE wildcards (\, %, _) because folder names contain underscores.
  v_like_prefix :=
    pg_catalog.replace(
      pg_catalog.replace(
        pg_catalog.replace(v_slot_prefix, E'\\', E'\\\\'),
        '%', E'\\%'
      ),
      '_', E'\\_'
    ) || '%';

  -- Serialize ALL confirmations for this exact logical media slot — including
  -- first-upload cases where zero storage_objects rows exist yet.
  -- Different stories, episodes, audio, video, covers, trailers, and demos each
  -- have distinct slot prefixes and remain fully independent.
  v_lock_key := pg_catalog.hashtextextended('dt_media_slot:' || v_slot_prefix, 0);
  perform pg_catalog.pg_advisory_xact_lock(v_lock_key);

  -- 1. Idempotency check under lock (handles duplicate requests & lost-response retries)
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
        'supersededCount', 0,
        'mediaRefSynced', false
      );
    end if;

    if v_existing.status = 'superseded' then
      -- Locate newest currently active object in this exact slot (if any)
      select so.object_path
        into v_newest_active_path
      from public.storage_objects so
      where so.object_path like v_like_prefix escape E'\\'
        and pg_catalog.strpos(so.object_path, v_slot_prefix) = 1
        and pg_catalog.strpos(pg_catalog.substr(so.object_path, pg_catalog.char_length(v_slot_prefix) + 1), '/') = 0
        and so.status = 'active'
      order by so.version desc, coalesce(so.created_at, so.updated_at) desc, so.object_path desc
      limit 1;

      return jsonb_build_object(
        'ok', true,
        'outcome', 'stale_superseded',
        'idempotent', true,
        'objectPath', v_object_path,
        'activeObjectPath', v_newest_active_path,
        'version', v_existing.version,
        'status', 'superseded',
        'supersededCount', 0,
        'mediaRefSynced', false
      );
    end if;

    raise exception 'DT_CONFLICT:object_status_conflict:Object path already exists with non-confirmable status (%).', v_existing.status;
  end if;

  -- 2. Lock and evaluate all currently active objects strictly inside this slot directory
  for v_active in
    select so.object_path, so.version, so.created_at, so.updated_at
    from public.storage_objects so
    where so.object_path like v_like_prefix escape E'\\'
      and pg_catalog.strpos(so.object_path, v_slot_prefix) = 1
      and pg_catalog.strpos(pg_catalog.substr(so.object_path, pg_catalog.char_length(v_slot_prefix) + 1), '/') = 0
      and so.status = 'active'
    for update
  loop
    v_active_ts := coalesce(v_active.created_at, v_active.updated_at, to_timestamp(0));

    -- Track deterministic newest active asset for reporting
    if v_newest_active_path is null
       or v_active.version > v_newest_active_ver
       or (v_active.version = v_newest_active_ver and v_active_ts > v_newest_active_ts)
       or (v_active.version = v_newest_active_ver and v_active_ts = v_newest_active_ts and v_active.object_path > v_newest_active_path)
    then
      v_newest_active_path := v_active.object_path;
      v_newest_active_ver := v_active.version;
      v_newest_active_ts := v_active_ts;
    end if;

    -- Candidate is older iff (version, issuedAt, objectPath) < active (version, createdAt, objectPath)
    if v_active.object_path <> v_object_path and (
         v_version < v_active.version
         or (v_version = v_active.version and v_issued_at < v_active_ts)
         or (v_version = v_active.version and v_issued_at = v_active_ts and v_object_path < v_active.object_path)
       )
    then
      v_has_newer := true;
    end if;
  end loop;

  -- 3. Stale completion: record late upload safely as 'superseded' WITHOUT
  --    modifying the active asset or deleting anything from Backblaze B2.
  if v_has_newer then
    insert into public.storage_objects (
      object_path,
      story_id,
      episode_id,
      owner_uid,
      provider,
      category,
      mime_type,
      size_bytes,
      etag,
      sha256,
      version,
      status,
      created_at,
      updated_at
    )
    values (
      v_object_path,
      v_story_id,
      v_episode_id,
      p_owner_uid,
      v_provider,
      v_category,
      v_mime_type,
      v_size_bytes,
      p_etag,
      p_sha256,
      v_version,
      'superseded',
      v_issued_at,
      v_now
    );

    return jsonb_build_object(
      'ok', true,
      'outcome', 'stale_superseded',
      'idempotent', false,
      'objectPath', v_object_path,
      'activeObjectPath', v_newest_active_path,
      'version', v_version,
      'status', 'superseded',
      'supersededCount', 0,
      'mediaRefSynced', false
    );
  end if;

  -- 4. Atomic winner commit: insert new active row and supersede older active
  --    rows strictly in this exact slot directory inside the same transaction.
  insert into public.storage_objects (
    object_path,
    story_id,
    episode_id,
    owner_uid,
    provider,
    category,
    mime_type,
    size_bytes,
    etag,
    sha256,
    version,
    status,
    created_at,
    updated_at
  )
  values (
    v_object_path,
    v_story_id,
    v_episode_id,
    p_owner_uid,
    v_provider,
    v_category,
    v_mime_type,
    v_size_bytes,
    p_etag,
    p_sha256,
    v_version,
    'active',
    v_issued_at,
    v_now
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

  -- 5. Optional atomic media reference update (opt-in; defaults to false to
  --    preserve the existing staged Creator Studio & Admin form save workflow).
  v_is_demo_slot := pg_catalog.strpos(v_slot_prefix, '/demo/') > 0;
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
          updated_at = v_now
      where e.id = v_episode_id
        and e.story_id = v_story_id
        and coalesce(e.is_deleted, false) = false;
      v_media_ref_synced := found;
    elsif v_category = 'video' then
      update public.episodes e
      set video_media_ref = v_media_ref,
          updated_at = v_now
      where e.id = v_episode_id
        and e.story_id = v_story_id
        and coalesce(e.is_deleted, false) = false;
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
    'supersededCount', v_superseded_count,
    'mediaRefSynced', v_media_ref_synced
  );
end;
$$;

-- Strictly restrict execution to the trusted backend service_role.
revoke all on function public.confirm_storage_object_upload(
  text, text, text, uuid, text, text, text, bigint, text, text, integer, text, timestamptz, boolean
) from public, anon, authenticated;

grant execute on function public.confirm_storage_object_upload(
  text, text, text, uuid, text, text, text, bigint, text, text, integer, text, timestamptz, boolean
) to service_role;
