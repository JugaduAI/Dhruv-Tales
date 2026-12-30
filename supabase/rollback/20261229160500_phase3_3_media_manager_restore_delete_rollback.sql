-- =============================================================================
-- Dhruv Tales — Phase 3.3 Rollback Script (Standalone Safe Rollback)
-- Target: supabase/migrations/20261229160500_phase3_3_media_manager_restore_delete.sql
--
-- IMPORTANT SAFETY GUARANTEES:
--   1. ABORTS SAFELY if any unfinished destructive deletion operations remain
--      ('pending_delete' storage objects or 'pending'/'storage_deleted' rows in
--      public.media_deletion_operations). Resolve or retry them BEFORE rolling back.
--   2. Restores the exact working Phase 3.2 14-argument
--      public.confirm_storage_object_upload(...) function in ONE execution —
--      no need to re-run the Phase 3.2 migration separately!
--   3. Preserves public.media_deletion_operations, public.audit_logs, and all
--      additive columns on storage_objects and episodes (including
--      audio_media_revision and video_media_revision) so zero operational
--      history or uploaded media metadata is lost.
--   4. Physically deleted Backblaze B2 objects/versions CANNOT be restored by SQL.
--   5. POST-ROLLBACK LIMITATION: Any rows left with status = 'staged' remain
--      safely preserved in Backblaze B2 and public.storage_objects (never
--      deleted), but cannot be committed via the rolled-back Phase 3.2 app until
--      Phase 3.3+ is re-applied or new uploads are performed on Phase 3.2.
--
-- Run manually in the Supabase SQL Editor only when rolling back Phase 3.3–3.5.
-- =============================================================================

-- 1. Safety guard: refuse rollback while destructive operations are unfinished
do $$
declare
  v_pending_ops integer := 0;
  v_pending_objs integer := 0;
begin
  if exists (
    select 1
    from information_schema.tables
    where table_schema = 'public'
      and table_name = 'media_deletion_operations'
  ) then
    select count(*)
      into v_pending_ops
    from public.media_deletion_operations
    where status in ('pending', 'storage_deleted');
  end if;

  if exists (
    select 1
    from information_schema.tables
    where table_schema = 'public'
      and table_name = 'storage_objects'
  ) then
    select count(*)
      into v_pending_objs
    from public.storage_objects
    where status = 'pending_delete';
  end if;

  if v_pending_ops > 0 or v_pending_objs > 0 then
    raise exception 'DT_ROLLBACK_ABORTED: Cannot roll back while % deletion operation(s) and % storage object(s) are unfinished (pending/storage_deleted/pending_delete). Retry or finalize them first.',
      v_pending_ops, v_pending_objs;
  end if;
end $$;

-- 2. Drop Phase 3.3 / 3.4 / 3.5 / 3.6 RPCs
drop function if exists public.update_storage_object_duration(
  uuid, integer, uuid, boolean, boolean
);
drop function if exists public.manually_reconcile_storage_object(
  uuid, text, text, uuid, text, boolean
);
drop function if exists public.save_episode_with_media_atomic(
  text, text, text, uuid, text, boolean, integer, text, text, text, text, integer, integer, boolean, jsonb, jsonb, jsonb, integer, integer, integer, integer, text, text, boolean, boolean, boolean, boolean, boolean, boolean, boolean, boolean, boolean, boolean
);
drop function if exists public.save_episode_with_media_atomic(
  text, text, text, uuid, text, boolean, integer, text, text, text, text, integer, integer, boolean, jsonb, jsonb, jsonb, integer, integer, integer, integer, text, text, boolean, boolean
);
drop function if exists public.get_storage_reconciliation_issues();
drop function if exists public.list_managed_storage_objects_page(
  uuid, text, text, text, text, text, text, integer, integer
);
drop function if exists public.get_storage_usage_summary(uuid);
drop function if exists public.finalize_media_deletion_operation(
  uuid, text, uuid, text, integer, integer, integer, boolean, text, text, boolean
);
drop function if exists public.begin_media_deletion_operation(uuid, uuid, boolean, uuid);
drop function if exists public.restore_storage_object_version(uuid, uuid, text, boolean, integer, text);
drop function if exists public.restore_storage_object_version(uuid, uuid, text, boolean);
drop function if exists public.commit_episode_media_selection(
  text, text, uuid, text, boolean, text, text, integer, integer, integer, integer, integer, text, text
);
drop function if exists public.commit_episode_media_selection(
  text, text, uuid, text, boolean, text, text, integer, integer, integer
);
drop function if exists public.reconcile_storage_object_associations();

-- 3. Drop the Phase 3.3/3.4 confirm_storage_object_upload overloads
drop function if exists public.confirm_storage_object_upload(
  text, text, text, uuid, text, text, text, bigint, text, text, integer, text, timestamptz, boolean, integer, text, boolean, uuid
);
drop function if exists public.confirm_storage_object_upload(
  text, text, text, uuid, text, text, text, bigint, text, text, integer, text, timestamptz, boolean, integer, text
);

-- 4. Recreate the exact working Phase 3.2 14-argument confirm_storage_object_upload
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

  if not exists (
    select 1 from public.stories s where s.id = v_story_id
  ) then
    raise exception 'DT_NOT_FOUND:story_not_found:Story does not exist.';
  end if;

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

    if v_newest_active_path is null
       or v_active.version > v_newest_active_ver
       or (v_active.version = v_newest_active_ver and v_active_ts > v_newest_active_ts)
       or (v_active.version = v_newest_active_ver and v_active_ts = v_newest_active_ts and v_active.object_path > v_newest_active_path)
    then
      v_newest_active_path := v_active.object_path;
      v_newest_active_ver := v_active.version;
      v_newest_active_ts := v_active_ts;
    end if;

    if v_active.object_path <> v_object_path and (
         v_version < v_active.version
         or (v_version = v_active.version and v_issued_at < v_active_ts)
         or (v_version = v_active.version and v_issued_at = v_active_ts and v_object_path < v_active.object_path)
       )
    then
      v_has_newer := true;
    end if;
  end loop;

  if v_has_newer then
    insert into public.storage_objects (
      object_path, story_id, episode_id, owner_uid, provider, category,
      mime_type, size_bytes, etag, sha256, version, status, created_at, updated_at
    )
    values (
      v_object_path, v_story_id, v_episode_id, p_owner_uid, v_provider, v_category,
      v_mime_type, v_size_bytes, p_etag, p_sha256, v_version, 'superseded', v_issued_at, v_now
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

  insert into public.storage_objects (
    object_path, story_id, episode_id, owner_uid, provider, category,
    mime_type, size_bytes, etag, sha256, version, status, created_at, updated_at
  )
  values (
    v_object_path, v_story_id, v_episode_id, p_owner_uid, v_provider, v_category,
    v_mime_type, v_size_bytes, p_etag, p_sha256, v_version, 'active', v_issued_at, v_now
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

revoke all on function public.confirm_storage_object_upload(
  text, text, text, uuid, text, text, text, bigint, text, text, integer, text, timestamptz, boolean
) from public, anon, authenticated;

grant execute on function public.confirm_storage_object_upload(
  text, text, text, uuid, text, text, text, bigint, text, text, integer, text, timestamptz, boolean
) to service_role;

-- 5. PRESERVED OBJECTS (intentionally NOT dropped to protect operational history):
--    - public.media_deletion_operations (durable manual deletion history)
--    - public.audit_logs (restore/delete audit trail)
--    - Additive columns on public.storage_objects & public.episodes
--      (including audio_media_revision and video_media_revision)
--    - Status check constraint (kept permissive so existing 'staged' or
--      'delete_failed' historical rows remain readable)
