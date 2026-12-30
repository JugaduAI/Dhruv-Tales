-- Phase 3.7 Rollback (updated in Phase 3.7.1) — Non-destructive rollback
-- SAFE: Preserves ALL recovered storage_objects.duration_sec, episodes.*_duration_sec,
-- episodes.audio_duration_state, episodes.video_duration_state, media revisions,
-- and audit_logs rows. Never deletes media files or destroys recovered metadata.
-- Supports safe rollback followed by clean Phase 3.7 reapplication.
--
-- Manual execution only — NEVER execute automatically against live production.

drop trigger if exists trg_episodes_sync_duration_state on public.episodes;
drop function if exists public.sync_episode_duration_state_trigger();

drop index if exists public.idx_storage_objects_duration_health;

drop function if exists public.get_media_metadata_health_summary();

drop function if exists public.list_media_missing_duration_page(
  text, text, integer, integer
);

-- Restore Phase 3.6 5-arg update_storage_object_duration BEFORE dropping helper.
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

-- Restore Phase 3.6 6-arg restore_storage_object_version cleanly.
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

  if exists (
    select 1 from public.media_deletion_operations mdo
    where mdo.storage_object_id = v_target.id
      and mdo.status in ('pending', 'storage_deleted')
  ) then
    raise exception 'DT_CONFLICT:deletion_in_progress:This version has an unfinished deletion operation and cannot be restored.';
  end if;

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

  update public.storage_objects so
  set status = 'superseded',
      updated_at = v_now
  where so.object_path like v_like_prefix escape E'\\'
    and pg_catalog.strpos(so.object_path, v_slot_prefix) = 1
    and pg_catalog.strpos(pg_catalog.substr(so.object_path, pg_catalog.char_length(v_slot_prefix) + 1), '/') = 0
    and so.id <> v_target.id
    and so.status = 'active';
  get diagnostics v_superseded_count = row_count;

  update public.storage_objects so
  set status = 'active',
      owner_uid = coalesce(v_story_owner_uid, so.owner_uid),
      activated_at = v_now,
      last_restored_at = v_now,
      last_restored_by_uid = p_actor_uid,
      deletion_error = null,
      updated_at = v_now
  where so.id = v_target.id;

  v_media_ref := jsonb_build_object(
    'provider', 's3',
    'id', v_target.object_path,
    'type', v_target.category
  );

  if v_target.category = 'audio' then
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

revoke all on function public.restore_storage_object_version(uuid, uuid, text, boolean, integer, text)
  from public, anon, authenticated;

grant execute on function public.restore_storage_object_version(uuid, uuid, text, boolean, integer, text)
  to service_role;

drop function if exists public.repair_storage_object_duration(
  uuid, integer, uuid, text, boolean, boolean, text, text
);
drop function if exists public.repair_storage_object_duration(
  uuid, integer, uuid, text, boolean, boolean, text, text, boolean, text, text, text, integer
);
drop function if exists public.is_storage_object_duration_eligible(text, text, text);
