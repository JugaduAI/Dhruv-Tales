-- =============================================================================
-- Dhruv Tales — Structured B2 Folders, 11-Digit User ID, Creator Uniqueness,
-- Story Folder ID, Versioned Replacements & Creator Soft-Delete (_dot)
-- Safe, additive, and idempotent. Run in Supabase SQL Editor.
-- =============================================================================

-- Ensure pgcrypto is enabled if needed by existing helpers (Supabase stores it in extensions)
create extension if not exists pgcrypto;

-- 1. Helper: generate a random valid 11-digit User ID
--    Rules: exactly 11 digits, starts with 1-9, NOT all 11 digits identical.
--    Uses built-in gen_random_uuid() (16 CSPRNG bytes in pg_catalog) so it works
--    regardless of whether pgcrypto lives in public or extensions schema.
create or replace function public.generate_unique_user_code()
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_candidate text;
  v_attempts integer := 0;
  v_i integer;
  v_bytes bytea;
begin
  loop
    v_attempts := v_attempts + 1;
    if v_attempts > 100 then
      raise exception 'Unable to generate a unique 11-digit user_code after 100 attempts.';
    end if;

    v_bytes := decode(replace(gen_random_uuid()::text, '-', ''), 'hex');
    -- First digit: 1..9 (never 0)
    v_candidate := (1 + (get_byte(v_bytes, 0) % 9))::text;
    for v_i in 1..10 loop
      v_candidate := v_candidate || (get_byte(v_bytes, v_i) % 10)::text;
    end loop;

    -- Reject all-identical digits (e.g. 11111111111)
    if v_candidate ~ '^([0-9])\1{10}$' then
      continue;
    end if;

    -- Ensure uniqueness in public.profiles
    if not exists (select 1 from public.profiles where user_code = v_candidate) then
      return v_candidate;
    end if;
  end loop;
end;
$$;

-- 2. Profiles: add unique 11-digit user_code + CHECK + one-time backfill
alter table public.profiles add column if not exists user_code text;

-- Drop old check if an older version existed with escaped regex, then re-add cleanly
alter table public.profiles drop constraint if exists profiles_user_code_format_chk;
alter table public.profiles
  add constraint profiles_user_code_format_chk
  check (
    user_code is null
    or (user_code ~ '^[1-9][0-9]{10}$' and user_code !~ '^([0-9])\1{10}$')
  );

create unique index if not exists idx_profiles_user_code_unique
  on public.profiles (user_code)
  where user_code is not null;

-- One-time backfill for existing users missing user_code
do $$
declare
  r record;
begin
  for r in select id from public.profiles where user_code is null loop
    update public.profiles
    set user_code = public.generate_unique_user_code()
    where id = r.id and user_code is null;
  end loop;
end $$;

-- Update signup trigger so every new user automatically gets a unique 11-digit user_code
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_email text;
  v_name text;
  v_avatar text;
  v_initials text;
  v_user_code text;
begin
  v_email := coalesce(new.email, '');
  v_name := coalesce(
    nullif(trim(new.raw_user_meta_data ->> 'full_name'), ''),
    nullif(trim(new.raw_user_meta_data ->> 'name'), ''),
    nullif(trim(new.raw_user_meta_data ->> 'display_name'), ''),
    nullif(split_part(v_email, '@', 1), ''),
    'Listener'
  );
  v_name := left(v_name, 80);
  v_avatar := nullif(trim(coalesce(new.raw_user_meta_data ->> 'avatar_url', new.raw_user_meta_data ->> 'picture', '')), '');
  v_initials := upper(left(regexp_replace(v_name, '[^A-Za-z0-9]', '', 'g'), 2));
  if v_initials = '' then
    v_initials := 'DT';
  end if;
  v_user_code := public.generate_unique_user_code();

  insert into public.profiles (
    id,
    email,
    phone_number,
    display_name,
    avatar_url,
    avatar_initials,
    user_code,
    role,
    banned,
    is_disabled
  )
  values (
    new.id,
    left(v_email, 200),
    nullif(trim(coalesce(new.phone, '')), ''),
    v_name,
    v_avatar,
    v_initials,
    v_user_code,
    'listener',
    false,
    false
  )
  on conflict (id) do update
  set user_code = coalesce(public.profiles.user_code, excluded.user_code);

  insert into public.wallets (user_id, stars, lifetime_purchased, lifetime_spent)
  values (new.id, 0, 0, 0)
  on conflict (user_id) do nothing;

  return new;
end;
$$;

-- Protect user_code from non-admin self-modification
create or replace function public.guard_profile_self_update()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if auth.uid() is null or public.is_admin() then
    new.updated_at := now();
    return new;
  end if;

  if new.role is distinct from old.role
     or new.banned is distinct from old.banned
     or new.is_disabled is distinct from old.is_disabled
     or new.warning_count is distinct from old.warning_count
     or new.banned_at is distinct from old.banned_at
     or new.ban_reason is distinct from old.ban_reason
     or new.email is distinct from old.email
     or new.user_code is distinct from old.user_code
  then
    raise exception 'Permission denied: cannot modify protected profile fields.';
  end if;

  new.updated_at := now();
  return new;
end;
$$;

-- 3. Creators: locked immutable folder_slug + case-insensitive global UNIQUE indexes
alter table public.creators add column if not exists folder_slug text;

-- Drop old identity lock trigger before backfill in case of re-run
drop trigger if exists trg_guard_creator_identity_lock on public.creators;

-- Collision-safe backfill for existing creators missing folder_slug
do $$
declare
  r record;
  v_slug text;
  v_code text;
  v_candidate text;
begin
  for r in
    select c.id, c.name, p.user_code
    from public.creators c
    left join public.profiles p on p.id = c.owner_uid
    where c.folder_slug is null
  loop
    v_slug := coalesce(
      nullif(trim(both '-' from regexp_replace(lower(coalesce(r.name, '')), '[^a-z0-9]+', '-', 'g')), ''),
      'creator'
    );
    v_code := case
      when r.user_code is not null and r.user_code ~ '^[1-9][0-9]{10}$' then r.user_code
      else public.generate_unique_user_code()
    end;
    v_candidate := v_slug || '_' || v_code;

    while exists (select 1 from public.creators where folder_slug = v_candidate) loop
      v_candidate := v_slug || '_' || public.generate_unique_user_code();
    end loop;

    update public.creators
    set folder_slug = v_candidate
    where id = r.id and folder_slug is null;
  end loop;
end $$;

create unique index if not exists idx_creators_folder_slug_unique
  on public.creators (folder_slug)
  where folder_slug is not null;

-- Case-insensitive unique indexes on creators (fail with a clear list if test duplicates exist)
do $$
declare
  v_dup_names text;
  v_dup_handles text;
begin
  select string_agg(val, ', ') into v_dup_names
  from (
    select lower(btrim(name)) as val
    from public.creators
    group by lower(btrim(name))
    having count(*) > 1
  ) d;

  if v_dup_names is not null then
    raise exception 'Duplicate creator names found (%). Rename or remove duplicates in public.creators, then re-run.', v_dup_names;
  end if;

  select string_agg(val, ', ') into v_dup_handles
  from (
    select lower(btrim(handle)) as val
    from public.creators
    group by lower(btrim(handle))
    having count(*) > 1
  ) d;

  if v_dup_handles is not null then
    raise exception 'Duplicate creator handles found (%). Rename or remove duplicates in public.creators, then re-run.', v_dup_handles;
  end if;
end $$;

create unique index if not exists idx_creators_name_lower_unique
  on public.creators (lower(btrim(name)));

create unique index if not exists idx_creators_handle_lower_unique
  on public.creators (lower(btrim(handle)));

-- Lock creator name, handle, and folder_slug after approval for non-admins
create or replace function public.guard_creator_identity_lock()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if auth.uid() is null or public.is_admin() then
    -- Even admins cannot rewrite an already-assigned folder_slug once media may exist
    if old.folder_slug is not null and new.folder_slug is distinct from old.folder_slug then
      raise exception 'Creator folder_slug is immutable once assigned.';
    end if;
    new.updated_at := now();
    return new;
  end if;

  if new.name is distinct from old.name
     or new.handle is distinct from old.handle
     or new.folder_slug is distinct from old.folder_slug
  then
    raise exception 'Creator studio name and handle are permanently locked after approval.';
  end if;

  new.updated_at := now();
  return new;
end;
$$;

create trigger trg_guard_creator_identity_lock
  before update on public.creators
  for each row execute function public.guard_creator_identity_lock();

-- 4. Creator Requests: pending & approved reserve name/handle; rejected releases them
do $$
declare
  v_dup_req_names text;
  v_dup_req_handles text;
begin
  select string_agg(val, ', ') into v_dup_req_names
  from (
    select lower(btrim(studio_name)) as val
    from public.creator_requests
    where status in ('pending', 'approved')
    group by lower(btrim(studio_name))
    having count(*) > 1
  ) d;

  if v_dup_req_names is not null then
    raise exception 'Duplicate pending/approved studio names in creator_requests (%). Reject or clean duplicates, then re-run.', v_dup_req_names;
  end if;

  select string_agg(val, ', ') into v_dup_req_handles
  from (
    select lower(btrim(handle)) as val
    from public.creator_requests
    where status in ('pending', 'approved')
    group by lower(btrim(handle))
    having count(*) > 1
  ) d;

  if v_dup_req_handles is not null then
    raise exception 'Duplicate pending/approved handles in creator_requests (%). Reject or clean duplicates, then re-run.', v_dup_req_handles;
  end if;
end $$;

create unique index if not exists idx_creator_requests_active_name_unique
  on public.creator_requests (lower(btrim(studio_name)))
  where status in ('pending', 'approved');

create unique index if not exists idx_creator_requests_active_handle_unique
  on public.creator_requests (lower(btrim(handle)))
  where status in ('pending', 'approved');

-- 5. Stories: immutable unique folder_id + collision-safe backfill
alter table public.stories add column if not exists folder_id text;

drop trigger if exists trg_guard_story_folder_id_lock on public.stories;

do $$
declare
  r record;
  v_fid text;
begin
  for r in select id from public.stories where folder_id is null loop
    loop
      v_fid := lower(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8));
      exit when not exists (select 1 from public.stories where folder_id = v_fid);
    end loop;

    update public.stories
    set folder_id = v_fid
    where id = r.id and folder_id is null;
  end loop;
end $$;

create unique index if not exists idx_stories_folder_id_unique
  on public.stories (folder_id)
  where folder_id is not null;

create or replace function public.guard_story_folder_id_lock()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if old.folder_id is not null and new.folder_id is distinct from old.folder_id then
    raise exception 'Story folder_id is immutable once assigned.';
  end if;
  new.updated_at := now();
  return new;
end;
$$;

create trigger trg_guard_story_folder_id_lock
  before update on public.stories
  for each row execute function public.guard_story_folder_id_lock();

-- 6. Episodes: soft_delete_tag ('_dot' when creator soft-deletes)
alter table public.episodes add column if not exists soft_delete_tag text;
alter table public.episodes add column if not exists deleted_at timestamptz;
alter table public.episodes add column if not exists deleted_by_uid uuid references auth.users(id) on delete set null;

create index if not exists idx_episodes_soft_deleted
  on public.episodes (is_deleted, soft_delete_tag)
  where is_deleted = true;

-- 7. Creator soft-delete RPC: hides episode from users & creator studio, tags '_dot',
--    renumbers remaining active episodes, and notifies Admin via audit_logs.
create or replace function public.creator_soft_delete_episode(p_episode_id text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_ep public.episodes%rowtype;
  v_story public.stories%rowtype;
  v_profile public.profiles%rowtype;
  v_audio_path text;
  v_video_path text;
  v_remaining integer := 0;
  v_idx integer := 0;
  v_rem record;
begin
  if v_uid is null then
    raise exception 'Authentication required.';
  end if;

  select * into v_profile from public.profiles where id = v_uid;
  if not found or v_profile.banned or v_profile.is_disabled then
    raise exception 'Account is not allowed to perform this action.';
  end if;

  select * into v_ep from public.episodes where id = p_episode_id;
  if not found then
    raise exception 'Episode not found.';
  end if;

  select * into v_story from public.stories where id = v_ep.story_id;
  if not found then
    raise exception 'Parent story not found.';
  end if;

  if not public.is_admin() and (v_ep.creator_owner_uid is distinct from v_uid and v_story.creator_owner_uid is distinct from v_uid) then
    raise exception 'Permission denied: you do not own this episode.';
  end if;

  v_audio_path := coalesce(v_ep.audio_ref ->> 'id', v_ep.media_ref ->> 'id', '');
  v_video_path := coalesce(v_ep.video_media_ref ->> 'id', '');

  update public.episodes
  set is_deleted = true,
      deleted_at = now(),
      deleted_by_uid = v_uid,
      soft_delete_tag = '_dot',
      updated_at = now()
  where id = p_episode_id;

  -- Renumber remaining active episodes in this story cleanly (1..N)
  for v_rem in
    select id
    from public.episodes
    where story_id = v_ep.story_id
      and is_deleted = false
    order by episode_number asc, created_at asc
  loop
    v_idx := v_idx + 1;
    update public.episodes
    set episode_number = v_idx, updated_at = now()
    where id = v_rem.id and episode_number is distinct from v_idx;
  end loop;
  v_remaining := v_idx;

  update public.stories
  set episode_count = v_remaining, updated_at = now()
  where id = v_ep.story_id;

  -- Record Admin notification in audit_logs (never renames/deletes B2 files)
  insert into public.audit_logs (
    admin_id,
    admin_email,
    action,
    target,
    target_id,
    details,
    summary
  )
  values (
    v_uid,
    coalesce(v_profile.email, ''),
    'episode_soft_delete',
    'episode',
    v_ep.id,
    jsonb_build_object(
      'softDeleteTag', '_dot',
      'storyId', v_story.id,
      'storyTitle', v_story.title,
      'episodeNumber', v_ep.episode_number,
      'episodeTitle', v_ep.title,
      'creatorName', v_story.creator_name,
      'creatorUserCode', coalesce(v_profile.user_code, ''),
      'audioPath', v_audio_path,
      'videoPath', v_video_path,
      'b2Action', 'kept_in_bucket_app_tag_only'
    ),
    format('Creator soft-deleted Ep %s "%s" from "%s" [_dot — B2 file kept for admin review]',
      v_ep.episode_number, v_ep.title, v_story.title)
  );

  return jsonb_build_object(
    'ok', true,
    'episodeId', v_ep.id,
    'softDeleteTag', '_dot',
    'remainingEpisodes', v_remaining
  );
end;
$$;

revoke all on function public.creator_soft_delete_episode(text) from public;
grant execute on function public.creator_soft_delete_episode(text) to authenticated;

-- 8. Storage Objects: allow 'superseded' status for old v1/v2 versions (manual cleanup only)
do $$
begin
  if exists (
    select 1 from information_schema.tables
    where table_schema = 'public' and table_name = 'storage_objects'
  ) then
    alter table public.storage_objects
      drop constraint if exists storage_objects_status_check;
    alter table public.storage_objects
      add constraint storage_objects_status_check
      check (status in ('active', 'superseded', 'deleted', 'migrated'));
  end if;
end $$;
