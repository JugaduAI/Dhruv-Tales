-- Phase 3.7 (corrected in Phase 3.7.1): Historical Media Duration Recovery,
-- Persistent Duration Provenance State, Metadata Health, Hardened Repair & Restore Consistency
-- Incremental, backward-compatible migration layered cleanly on top of deployed Phase 3.3–3.6.
-- SAFE: Zero destructive resets, zero guessed duration backfills, zero media deletion,
-- zero modification of existing storage paths or optimistic-concurrency revisions.
--
-- Manual execution only — NEVER execute automatically against live production.

-- 1. Persistent format-specific duration provenance columns on public.episodes.
--    Distinguishes:
--      - 'verified' : format-specific duration column holds an authoritative measured duration (1..86400)
--      - 'unknown'  : current active media for this slot is explicitly unmeasured; episodes.duration_sec
--                     is only a NOT NULL CHECK (>= 1) compatibility fallback and MUST NOT be displayed
--                     as a verified duration for this slot.
--      - 'legacy'   : pre-existing row without format-specific measurement (trustworthy legacy behavior preserved).
alter table public.episodes
  add column if not exists audio_duration_state text not null default 'legacy',
  add column if not exists video_duration_state text not null default 'legacy';

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'episodes_audio_duration_state_check'
  ) then
    alter table public.episodes
      add constraint episodes_audio_duration_state_check
      check (audio_duration_state in ('verified', 'unknown', 'legacy'));
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'episodes_video_duration_state_check'
  ) then
    alter table public.episodes
      add constraint episodes_video_duration_state_check
      check (video_duration_state in ('verified', 'unknown', 'legacy'));
  end if;
end $$;

-- One-time safe provenance alignment strictly from ALREADY-VERIFIED numeric columns.
-- Never guesses durations and never converts legacy rows to unknown.
update public.episodes
set audio_duration_state = 'verified'
where audio_duration_sec is not null
  and audio_duration_sec > 0
  and audio_duration_sec <= 86400
  and audio_duration_state is distinct from 'verified';

update public.episodes
set video_duration_state = 'verified'
where video_duration_sec is not null
  and video_duration_sec > 0
  and video_duration_sec <= 86400
  and video_duration_state is distinct from 'verified';

-- Lightweight trigger keeping duration provenance consistent across BOTH Phase 3.6
-- (SQL-first window) and Phase 3.7 write paths without duplicating save RPCs.
create or replace function public.sync_episode_duration_state_trigger()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  -- Audio slot provenance
  if new.audio_duration_sec is not null
     and new.audio_duration_sec > 0
     and new.audio_duration_sec <= 86400 then
    new.audio_duration_state := 'verified';
  elsif tg_op = 'UPDATE'
     and nullif(pg_catalog.btrim(coalesce(new.audio_ref->>'id', '')), '')
         is distinct from nullif(pg_catalog.btrim(coalesce(old.audio_ref->>'id', '')), '') then
    new.audio_duration_state := case
      when nullif(pg_catalog.btrim(coalesce(new.audio_ref->>'id', '')), '') is null then 'legacy'
      else 'unknown'
    end;
  end if;

  -- Video slot provenance
  if new.video_duration_sec is not null
     and new.video_duration_sec > 0
     and new.video_duration_sec <= 86400 then
    new.video_duration_state := 'verified';
  elsif tg_op = 'UPDATE'
     and nullif(pg_catalog.btrim(coalesce(new.video_media_ref->>'id', '')), '')
         is distinct from nullif(pg_catalog.btrim(coalesce(old.video_media_ref->>'id', '')), '') then
    new.video_duration_state := case
      when nullif(pg_catalog.btrim(coalesce(new.video_media_ref->>'id', '')), '') is null then 'legacy'
      else 'unknown'
    end;
  end if;

  return new;
end;
$$;

drop trigger if exists trg_episodes_sync_duration_state on public.episodes;
create trigger trg_episodes_sync_duration_state
  before insert or update of audio_duration_sec, video_duration_sec, audio_ref, video_media_ref
  on public.episodes
  for each row
  execute function public.sync_episode_duration_state_trigger();

-- 2. Partial index to keep metadata-health scans cheap on large catalogs.
create index if not exists idx_storage_objects_duration_health
  on public.storage_objects (status, category, updated_at desc)
  where category in ('audio', 'video')
    and status in ('active', 'superseded', 'staged');

-- 3. Shared SQL eligibility predicate (immutable pure function, safe for all RPCs).
create or replace function public.is_storage_object_duration_eligible(
  p_category text,
  p_status text,
  p_object_path text
)
returns boolean
language sql
immutable
set search_path = public, pg_temp
as $$
  select
    coalesce(p_category, '') in ('audio', 'video')
    and coalesce(p_status, '') in ('active', 'superseded', 'staged')
    and coalesce(p_object_path, '') <> ''
    and pg_catalog.lower(p_object_path) not like '%/cover/%'
    and pg_catalog.lower(p_object_path) not like '%/covers/%'
    and pg_catalog.lower(p_object_path) not like '%/trailer/%'
    and pg_catalog.lower(p_object_path) not like '%/trailers/%'
    and pg_catalog.lower(p_object_path) not like '%_trailer/%'
    and pg_catalog.lower(p_object_path) not like '%/demo/%'
    and pg_catalog.lower(p_object_path) not like '%/demos/%'
    and not (p_category = 'audio' and pg_catalog.lower(p_object_path) like '%/video/%')
    and not (p_category = 'video' and pg_catalog.lower(p_object_path) like '%/audio/%');
$$;

revoke all on function public.is_storage_object_duration_eligible(text, text, text)
  from public, anon, authenticated;

grant execute on function public.is_storage_object_duration_eligible(text, text, text)
  to service_role;

-- 4. Admin-only aggregate summary for Media Metadata Health.
create or replace function public.get_media_metadata_health_summary()
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with eligible as (
    select
      so.status,
      so.category,
      (so.duration_sec is not null and so.duration_sec > 0 and so.duration_sec <= 86400) as is_valid
    from public.storage_objects so
    where public.is_storage_object_duration_eligible(so.category, so.status, so.object_path)
      and exists (select 1 from public.stories s where s.id = so.story_id)
      and (
        so.episode_id is null
        or exists (
          select 1 from public.episodes e
          where e.id = so.episode_id and e.story_id = so.story_id
        )
      )
  )
  select jsonb_build_object(
    'totalEligible', count(*)::integer,
    'verifiedCount', count(*) filter (where is_valid)::integer,
    'missingOrInvalidCount', count(*) filter (where not is_valid)::integer,
    'activeNeedsRepair', count(*) filter (where not is_valid and status = 'active')::integer,
    'archivedNeedsRepair', count(*) filter (where not is_valid and status = 'superseded')::integer,
    'stagedNeedsRepair', count(*) filter (where not is_valid and status = 'staged')::integer,
    'audioNeedsRepair', count(*) filter (where not is_valid and category = 'audio')::integer,
    'videoNeedsRepair', count(*) filter (where not is_valid and category = 'video')::integer
  )
  from eligible;
$$;

revoke all on function public.get_media_metadata_health_summary()
  from public, anon, authenticated;

grant execute on function public.get_media_metadata_health_summary()
  to service_role;

-- 5. Paginated list of eligible audio/video objects with missing or invalid durations.
create or replace function public.list_media_missing_duration_page(
  p_status text default 'all',
  p_category text default 'all',
  p_page integer default 1,
  p_page_size integer default 25
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_status text := lower(coalesce(nullif(btrim(p_status), ''), 'all'));
  v_category text := lower(coalesce(nullif(btrim(p_category), ''), 'all'));
  v_page integer := greatest(1, coalesce(p_page, 1));
  v_page_size integer := least(100, greatest(1, coalesce(p_page_size, 25)));
  v_offset integer := (v_page - 1) * v_page_size;
  v_total integer := 0;
  v_total_pages integer := 1;
  v_items jsonb := '[]'::jsonb;
begin
  if v_status not in ('all', 'active', 'superseded', 'staged') then
    v_status := 'all';
  end if;
  if v_category not in ('all', 'audio', 'video') then
    v_category := 'all';
  end if;

  select count(*)::integer
    into v_total
  from public.storage_objects so
  where public.is_storage_object_duration_eligible(so.category, so.status, so.object_path)
    and exists (select 1 from public.stories s where s.id = so.story_id)
    and (
      so.episode_id is null
      or exists (
        select 1 from public.episodes e
        where e.id = so.episode_id and e.story_id = so.story_id
      )
    )
    and (so.duration_sec is null or so.duration_sec <= 0 or so.duration_sec > 86400)
    and (v_status = 'all' or so.status = v_status)
    and (v_category = 'all' or so.category = v_category);

  v_total_pages := greatest(1, ceil(v_total::numeric / v_page_size)::integer);

  select coalesce(jsonb_agg(row_json order by sort_status asc, sort_updated desc, sort_id asc), '[]'::jsonb)
    into v_items
  from (
    select
      case so.status
        when 'active' then 1
        when 'superseded' then 2
        else 3
      end as sort_status,
      so.updated_at as sort_updated,
      so.id as sort_id,
      jsonb_build_object(
        'id', so.id,
        'storyId', so.story_id,
        'storyTitle', coalesce(s.title, so.story_id),
        'episodeId', so.episode_id,
        'episodeNumber', e.episode_number,
        'episodeTitle', e.title,
        'category', so.category,
        'status', so.status,
        'version', so.version,
        'sizeBytes', so.size_bytes,
        'durationSec', so.duration_sec,
        'originalFileName', so.original_file_name,
        'objectPath', so.object_path,
        'audioMediaRevision', e.audio_media_revision,
        'videoMediaRevision', e.video_media_revision,
        'updatedAt', so.updated_at,
        'createdAt', so.created_at
      ) as row_json
    from public.storage_objects so
    join public.stories s on s.id = so.story_id
    left join public.episodes e on e.id = so.episode_id and e.story_id = so.story_id
    where public.is_storage_object_duration_eligible(so.category, so.status, so.object_path)
      and (so.episode_id is null or e.id is not null)
      and (so.duration_sec is null or so.duration_sec <= 0 or so.duration_sec > 86400)
      and (v_status = 'all' or so.status = v_status)
      and (v_category = 'all' or so.category = v_category)
    order by sort_status asc, sort_updated desc, sort_id asc
    limit v_page_size offset v_offset
  ) q;

  return jsonb_build_object(
    'items', v_items,
    'pagination', jsonb_build_object(
      'page', v_page,
      'pageSize', v_page_size,
      'totalItems', v_total,
      'totalPages', v_total_pages
    )
  );
end;
$$;

revoke all on function public.list_media_missing_duration_page(
  text, text, integer, integer
) from public, anon, authenticated;

grant execute on function public.list_media_missing_duration_page(
  text, text, integer, integer
) to service_role;

-- 6. Hardened duration repair RPC with:
--    - Consistent advisory lock ordering (matches restore_storage_object_version -> deadlock-free)
--    - Mandatory existing profile + active (not banned/disabled) check
--    - Force-overwrite restricted to Admin only
--    - Aligned eligibility (status in active/superseded/staged, excludes cover/covers/trailer/trailers/_trailer/demo/demos, category/slot mismatch, invalid parent story/episode)
--    - Full OCC preconditions: expectedObjectPath, expectedEpisodeId (distinguishing explicit NULL via p_expected_episode_id_set), expectedStatus, expectedCategory, expectedStoryId, expectedSlotRevision
--    - Primary-format rule: video updates episodes.duration_sec ONLY for video-only episodes (never overwrites hybrid primary duration)
--    - Updates audio_duration_state/video_duration_state = 'verified' without bumping media revisions
--    - Emits media_duration_repaired audit log strictly when duration/provenance changed (no signed URLs/tokens)
drop function if exists public.repair_storage_object_duration(
  uuid, integer, uuid, text, boolean, boolean, text, text
);

create or replace function public.repair_storage_object_duration(
  p_storage_object_id uuid,
  p_duration_sec integer,
  p_actor_uid uuid,
  p_actor_email text default '',
  p_actor_is_admin boolean default false,
  p_force boolean default false,
  p_expected_episode_id text default null,
  p_expected_object_path text default null,
  p_expected_episode_id_set boolean default false,
  p_expected_status text default null,
  p_expected_category text default null,
  p_expected_story_id text default null,
  p_expected_slot_revision integer default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_pre public.storage_objects%rowtype;
  v_obj public.storage_objects%rowtype;
  v_ep public.episodes%rowtype;
  v_story_owner_uid uuid;
  v_story_title text := '';
  v_dur integer := case
    when p_duration_sec is not null and p_duration_sec > 0 and p_duration_sec <= 86400 then p_duration_sec
    else null
  end;
  v_actor_banned boolean := false;
  v_actor_disabled boolean := false;
  v_slot_prefix text := '';
  v_lock_key bigint;
  v_prev_dur integer := null;
  v_has_valid_existing boolean := false;
  v_ep_updated boolean := false;
  v_ep_dur_changed boolean := false;
  v_ep_target_slot text := null;
  v_is_video_only boolean := false;
  v_expected_ep_clean text := null;
  v_now timestamptz := pg_catalog.now();
begin
  if p_storage_object_id is null or p_actor_uid is null or v_dur is null then
    raise exception 'DT_INVALID:invalid_request:storageObjectId, actorUid, and valid durationSec (1..86400) are required.';
  end if;

  if coalesce(p_force, false) and not coalesce(p_actor_is_admin, false) then
    raise exception 'DT_FORBIDDEN:force_admin_only:Only administrators can overwrite an existing verified duration.';
  end if;

  if p_expected_slot_revision is not null and p_expected_slot_revision < 0 then
    raise exception 'DT_INVALID:invalid_expected_revision:Expected media revision must be non-negative.';
  end if;

  select coalesce(p.banned, false), coalesce(p.is_disabled, false)
    into v_actor_banned, v_actor_disabled
  from public.profiles p
  where p.id = p_actor_uid;

  if not found then
    raise exception 'DT_FORBIDDEN:profile_missing:Actor profile was not found.';
  end if;

  if v_actor_banned or v_actor_disabled then
    raise exception 'DT_FORBIDDEN:account_suspended:Suspended or disabled accounts cannot update media metadata.';
  end if;

  -- Non-locking pre-read solely to compute identical advisory lock key as restore_storage_object_version.
  select *
    into v_pre
  from public.storage_objects so
  where so.id = p_storage_object_id;

  if not found then
    raise exception 'DT_NOT_FOUND:object_not_found:Media record not found.';
  end if;

  v_slot_prefix := pg_catalog.regexp_replace(coalesce(v_pre.object_path, ''), '[^/]+$', '');
  if v_slot_prefix <> '' then
    v_lock_key := pg_catalog.hashtextextended('dt_media_slot:' || v_slot_prefix, 0);
    perform pg_catalog.pg_advisory_xact_lock(v_lock_key);
  end if;

  -- Authoritative locked read (same order as restore: advisory -> storage_objects -> episodes).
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

  if v_obj.status = 'pending_delete' then
    raise exception 'DT_CONFLICT:object_pending_delete:Cannot update duration while media deletion is in progress.';
  end if;

  if not public.is_storage_object_duration_eligible(v_obj.category, v_obj.status, v_obj.object_path) then
    raise exception 'DT_INVALID:ineligible_media:Duration repair applies only to eligible episode audio and video files.';
  end if;

  select s.creator_owner_uid, coalesce(s.title, '')
    into v_story_owner_uid, v_story_title
  from public.stories s
  where s.id = v_obj.story_id;

  if not found then
    raise exception 'DT_NOT_FOUND:story_not_found:Parent story not found.';
  end if;

  if not coalesce(p_actor_is_admin, false) and v_story_owner_uid is distinct from p_actor_uid then
    raise exception 'DT_FORBIDDEN:not_owner:You can only update metadata for stories you currently own.';
  end if;

  -- Optimistic state guards captured before async browser metadata probing.
  if p_expected_object_path is not null
     and btrim(p_expected_object_path) <> ''
     and v_obj.object_path is distinct from btrim(p_expected_object_path) then
    raise exception 'DT_CONFLICT:stale_media_metadata:Media object changed since duration probe started. Refresh and retry.';
  end if;

  if p_expected_story_id is not null
     and btrim(p_expected_story_id) <> ''
     and v_obj.story_id is distinct from btrim(p_expected_story_id) then
    raise exception 'DT_CONFLICT:stale_media_metadata:Media story association changed since duration probe started. Refresh and retry.';
  end if;

  if p_expected_category is not null
     and btrim(p_expected_category) <> ''
     and v_obj.category is distinct from lower(btrim(p_expected_category)) then
    raise exception 'DT_CONFLICT:stale_media_metadata:Media category changed since duration probe started. Refresh and retry.';
  end if;

  if p_expected_status is not null
     and btrim(p_expected_status) <> ''
     and v_obj.status is distinct from lower(btrim(p_expected_status)) then
    raise exception 'DT_CONFLICT:stale_media_metadata:Media status changed since duration probe started (e.g., activated or restored). Refresh and retry.';
  end if;

  if coalesce(p_expected_episode_id_set, false) then
    v_expected_ep_clean := nullif(btrim(coalesce(p_expected_episode_id, '')), '');
    if v_obj.episode_id is distinct from v_expected_ep_clean then
      raise exception 'DT_CONFLICT:stale_media_metadata:Media episode assignment changed since duration probe started. Refresh and retry.';
    end if;
  elsif p_expected_episode_id is not null then
    v_expected_ep_clean := nullif(btrim(p_expected_episode_id), '');
    if coalesce(v_obj.episode_id, '') is distinct from coalesce(v_expected_ep_clean, '') then
      raise exception 'DT_CONFLICT:stale_media_metadata:Media episode assignment changed since duration probe started. Refresh and retry.';
    end if;
  end if;

  -- Reject mismatched episode-story association even for archived objects.
  if v_obj.episode_id is not null then
    select *
      into v_ep
    from public.episodes e
    where e.id = v_obj.episode_id
      and e.story_id = v_obj.story_id
    for update;

    if not found then
      raise exception 'DT_CONFLICT:episode_story_mismatch:Linked episode does not belong to the media object''s story.';
    end if;

    if p_expected_slot_revision is not null and v_obj.status = 'active' then
      if v_obj.category = 'audio' and coalesce(v_ep.audio_media_revision, 0) <> p_expected_slot_revision then
        raise exception 'DT_CONFLICT:stale_media_metadata:Audio media revision changed since duration probe started. Refresh and retry.';
      elsif v_obj.category = 'video' and coalesce(v_ep.video_media_revision, 0) <> p_expected_slot_revision then
        raise exception 'DT_CONFLICT:stale_media_metadata:Video media revision changed since duration probe started. Refresh and retry.';
      end if;
    end if;
  end if;

  v_prev_dur := v_obj.duration_sec;
  v_has_valid_existing := (v_prev_dur is not null and v_prev_dur > 0 and v_prev_dur <= 86400);

  if v_has_valid_existing and not coalesce(p_force, false) then
    return jsonb_build_object(
      'ok', true,
      'updated', false,
      'skipped', true,
      'reason', 'already_verified',
      'storageObjectId', v_obj.id,
      'durationSec', v_prev_dur,
      'previousDurationSec', v_prev_dur,
      'status', v_obj.status,
      'episodeUpdated', false
    );
  end if;

  update public.storage_objects so
  set duration_sec = v_dur,
      updated_at = v_now
  where so.id = v_obj.id;

  -- Metadata-only update: NEVER touch media refs, revisions, or activate archived/staged files.
  if v_obj.status = 'active' and v_obj.episode_id is not null and coalesce(v_ep.is_deleted, false) = false then
    if v_obj.category = 'audio'
       and (
         coalesce(v_ep.audio_ref->>'id', '') = v_obj.object_path
         or (
           v_ep.audio_ref is null
           and coalesce(v_ep.media_ref->>'id', '') = v_obj.object_path
           and coalesce(v_ep.media_ref->>'type', 'audio') = 'audio'
         )
       ) then
      v_ep_target_slot := 'audio';
      v_ep_dur_changed := (
        v_ep.audio_duration_sec is distinct from v_dur
        or v_ep.audio_duration_state is distinct from 'verified'
        or v_ep.duration_sec is distinct from v_dur
      );
      update public.episodes e
      set audio_duration_sec = v_dur,
          audio_duration_state = 'verified',
          duration_sec = v_dur,
          updated_at = v_now
      where e.id = v_ep.id;
      v_ep_updated := found;
    elsif v_obj.category = 'video'
       and (
         coalesce(v_ep.video_media_ref->>'id', '') = v_obj.object_path
         or coalesce(v_ep.audio_ref->>'id', '') = v_obj.object_path
         or (
           coalesce(v_ep.media_ref->>'id', '') = v_obj.object_path
           and coalesce(v_ep.media_ref->>'type', '') = 'video'
         )
       ) then
      v_ep_target_slot := 'video';
      -- Primary format rule: video updates general episodes.duration_sec ONLY for video-only episodes.
      -- On hybrid episodes, audio remains primary even if audio duration is currently unknown/legacy.
      v_is_video_only := (
        nullif(pg_catalog.btrim(coalesce(v_ep.audio_ref->>'id', '')), '') is null
        or coalesce(v_ep.audio_ref->>'id', '') = v_obj.object_path
        or coalesce(v_ep.audio_ref->>'type', '') = 'video'
      );
      declare
        v_next_ep_dur integer := case
          when v_is_video_only then v_dur
          else greatest(1, coalesce(v_ep.duration_sec, 1))
        end;
      begin
        v_ep_dur_changed := (
          v_ep.video_duration_sec is distinct from v_dur
          or v_ep.video_duration_state is distinct from 'verified'
          or v_ep.duration_sec is distinct from v_next_ep_dur
        );
        update public.episodes e
        set video_duration_sec = v_dur,
            video_duration_state = 'verified',
            duration_sec = v_next_ep_dur,
            updated_at = v_now
        where e.id = v_ep.id;
        v_ep_updated := found;
      end;
    end if;
  end if;

  if (v_prev_dur is distinct from v_dur) or v_ep_dur_changed then
    insert into public.audit_logs (
      admin_id, admin_email, action, target, target_id, details, summary
    )
    values (
      p_actor_uid,
      coalesce(p_actor_email, ''),
      'media_duration_repaired',
      'storage_objects',
      v_obj.id::text,
      jsonb_build_object(
        'storyId', v_obj.story_id,
        'storyTitle', v_story_title,
        'episodeId', v_obj.episode_id,
        'category', v_obj.category,
        'version', v_obj.version,
        'status', v_obj.status,
        'previousDurationSec', v_prev_dur,
        'durationSec', v_dur,
        'episodeUpdated', v_ep_updated,
        'episodeSlot', v_ep_target_slot,
        'forced', coalesce(p_force, false),
        'actorIsAdmin', coalesce(p_actor_is_admin, false)
      ),
      pg_catalog.format(
        'Repaired %s v%s duration (%ss -> %ss) for "%s"',
        v_obj.category,
        v_obj.version,
        coalesce(v_prev_dur::text, 'unknown'),
        v_dur::text,
        coalesce(nullif(v_story_title, ''), v_obj.story_id)
      )
    );
  end if;

  return jsonb_build_object(
    'ok', true,
    'updated', true,
    'storageObjectId', v_obj.id,
    'durationSec', v_dur,
    'previousDurationSec', v_prev_dur,
    'status', v_obj.status,
    'episodeUpdated', v_ep_updated,
    'episodeSlot', v_ep_target_slot
  );
end;
$$;

revoke all on function public.repair_storage_object_duration(
  uuid, integer, uuid, text, boolean, boolean, text, text, boolean, text, text, text, integer
) from public, anon, authenticated;

grant execute on function public.repair_storage_object_duration(
  uuid, integer, uuid, text, boolean, boolean, text, text, boolean, text, text, text, integer
) to service_role;

-- 7. Preserve exact 5-arg signature of update_storage_object_duration for full
--    backward compatibility with Phase 3.6 callers and existing tests.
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
begin
  return public.repair_storage_object_duration(
    p_storage_object_id := p_storage_object_id,
    p_duration_sec := p_duration_sec,
    p_actor_uid := p_actor_uid,
    p_actor_email := '',
    p_actor_is_admin := p_actor_is_admin,
    p_force := p_force,
    p_expected_episode_id := null,
    p_expected_object_path := null,
    p_expected_episode_id_set := false,
    p_expected_status := null,
    p_expected_category := null,
    p_expected_story_id := null,
    p_expected_slot_revision := null
  );
end;
$$;

revoke all on function public.update_storage_object_duration(
  uuid, integer, uuid, boolean, boolean
) from public, anon, authenticated;

grant execute on function public.update_storage_object_duration(
  uuid, integer, uuid, boolean, boolean
) to service_role;

-- 8. Upgrade existing 6-arg restore_storage_object_version IN PLACE (exact signature preserved!)
--    so restoring an unmeasured historical file persists audio_duration_state/video_duration_state = 'unknown'
--    and restoring a verified file sets 'verified', while preserving primary-format rules on hybrid episodes.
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
  v_ep_audio_state text := 'legacy';
  v_ep_video_state text := 'legacy';
  v_ep_dur integer;
  v_ep_audio_ref_id text := null;
  v_ep_audio_ref_type text := null;
  v_slot_prefix text;
  v_lower_slot text;
  v_like_prefix text;
  v_lock_key bigint;
  v_prev_active_path text := null;
  v_superseded_count integer := 0;
  v_ep_rows integer := 0;
  v_media_ref jsonb;
  v_is_valid_dur boolean := false;
  v_is_video_only boolean := false;
  v_new_dur integer := null;
  v_ep_audio_rev integer := 0;
  v_ep_video_rev integer := 0;
  v_next_audio_dur integer := null;
  v_next_video_dur integer := null;
  v_next_audio_state text := 'legacy';
  v_next_video_state text := 'legacy';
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

  if not found then
    raise exception 'DT_FORBIDDEN:profile_missing:Actor profile was not found.';
  end if;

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
     or pg_catalog.strpos(v_lower_slot, '/demos/') > 0
     or pg_catalog.strpos(v_lower_slot, '/cover/') > 0
     or pg_catalog.strpos(v_lower_slot, '/covers/') > 0
     or pg_catalog.strpos(v_lower_slot, '/trailer/') > 0
     or pg_catalog.strpos(v_lower_slot, '/trailers/') > 0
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
      select e.audio_duration_sec, e.video_duration_sec,
             e.audio_duration_state, e.video_duration_state,
             e.audio_media_revision, e.video_media_revision
        into v_ep_audio_dur, v_ep_video_dur,
             v_ep_audio_state, v_ep_video_state,
             v_ep_audio_rev, v_ep_video_rev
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
      'durationSec', case when v_target.duration_sec > 0 and v_target.duration_sec <= 86400 then v_target.duration_sec else null end,
      'durationMeasured', (v_target.duration_sec is not null and v_target.duration_sec > 0 and v_target.duration_sec <= 86400),
      'audioDurationSec', v_ep_audio_dur,
      'videoDurationSec', v_ep_video_dur,
      'audioDurationState', coalesce(v_ep_audio_state, 'legacy'),
      'videoDurationState', coalesce(v_ep_video_state, 'legacy'),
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
         e.audio_duration_sec, e.video_duration_sec,
         e.audio_duration_state, e.video_duration_state,
         e.duration_sec,
         e.audio_media_revision, e.video_media_revision,
         nullif(pg_catalog.btrim(coalesce(e.audio_ref->>'id', '')), ''),
         nullif(pg_catalog.btrim(coalesce(e.audio_ref->>'type', '')), ''),
         nullif(pg_catalog.btrim(coalesce(e.video_media_ref->>'id', '')), '')
    into v_ep_story_id, v_ep_title, v_ep_number, v_ep_deleted,
         v_ep_audio_dur, v_ep_video_dur,
         v_ep_audio_state, v_ep_video_state,
         v_ep_dur,
         v_ep_audio_rev, v_ep_video_rev,
         v_ep_audio_ref_id,
         v_ep_audio_ref_type,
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
    if p_expected_active_path is not null and coalesce(v_ep_audio_ref_id, '') <> p_expected_active_path then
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
  v_is_valid_dur := (
    v_target.duration_sec is not null
    and v_target.duration_sec > 0
    and v_target.duration_sec <= 86400
  );

  if v_target.category = 'audio' then
    v_next_audio_dur := case when v_is_valid_dur then v_target.duration_sec else null end;
    v_next_audio_state := case when v_is_valid_dur then 'verified' else 'unknown' end;
    v_next_video_dur := v_ep_video_dur;
    v_next_video_state := coalesce(v_ep_video_state, 'legacy');
    v_new_dur := v_next_audio_dur;
    update public.episodes e
    set audio_ref = v_media_ref,
        media_ref = v_media_ref,
        audio_duration_sec = v_next_audio_dur,
        audio_duration_state = v_next_audio_state,
        duration_sec = case
          when v_is_valid_dur then v_target.duration_sec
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
    v_next_audio_state := coalesce(v_ep_audio_state, 'legacy');
    v_next_video_dur := case when v_is_valid_dur then v_target.duration_sec else null end;
    v_next_video_state := case when v_is_valid_dur then 'verified' else 'unknown' end;
    v_is_video_only := (
      v_ep_audio_ref_id is null
      or v_ep_audio_ref_id = v_target.object_path
      or coalesce(v_ep_audio_ref_type, '') = 'video'
    );
    v_new_dur := case when v_is_valid_dur then v_target.duration_sec else null end;
    update public.episodes e
    set video_media_ref = v_media_ref,
        video_duration_sec = v_next_video_dur,
        video_duration_state = v_next_video_state,
        duration_sec = case
          when v_is_valid_dur and v_is_video_only then v_target.duration_sec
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
      'durationSec', v_new_dur,
      'durationMeasured', v_is_valid_dur,
      'audioDurationState', v_next_audio_state,
      'videoDurationState', v_next_video_state,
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
    'durationSec', v_new_dur,
    'durationMeasured', v_is_valid_dur,
    'audioDurationSec', v_next_audio_dur,
    'videoDurationSec', v_next_video_dur,
    'audioDurationState', v_next_audio_state,
    'videoDurationState', v_next_video_state,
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
