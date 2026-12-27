-- =============================================================================
-- Dhruv Tales — Production Supabase (PostgreSQL + Auth + RLS) Schema
-- Run this entire file in the Supabase SQL Editor (https://supabase.com/dashboard).
-- Safe to re-run (idempotent tables, indexes, triggers, policies, and RPCs).
-- =============================================================================

create extension if not exists pgcrypto;

-- -----------------------------------------------------------------------------
-- 1. PROFILES
-- -----------------------------------------------------------------------------
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text not null default '',
  phone_number text,
  display_name text not null default 'Listener',
  avatar_url text,
  avatar_initials text not null default 'DT',
  bio text not null default '',
  preferred_language text not null default 'en',
  preferred_format text not null default 'audio' check (preferred_format in ('audio', 'video')),
  user_code text unique check (user_code is null or (user_code ~ '^[1-9][0-9]{10}$' and user_code !~ '^([0-9])\1{10}$')),
  role text not null default 'listener' check (role in ('listener', 'creator', 'admin')),
  banned boolean not null default false,
  is_disabled boolean not null default false,
  warning_count integer not null default 0 check (warning_count >= 0),
  banned_at timestamptz,
  ban_reason text,
  last_seen timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_profiles_role on public.profiles (role);
create index if not exists idx_profiles_banned on public.profiles (banned) where banned = true;

-- -----------------------------------------------------------------------------
-- 2. CATEGORIES & CREATORS
-- -----------------------------------------------------------------------------
create table if not exists public.categories (
  id text primary key,
  slug text not null unique,
  name_en text not null,
  name_hi text not null,
  description_en text not null default '',
  description_hi text not null default '',
  accent_hex text not null default '#E5A93C',
  sort_order integer not null default 0,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_categories_active_sort on public.categories (is_active, sort_order);

create table if not exists public.creators (
  id text primary key default ('creator-' || gen_random_uuid()::text),
  owner_uid uuid references auth.users(id) on delete set null,
  name text not null,
  handle text not null,
  folder_slug text unique,
  bio_en text not null default '',
  bio_hi text not null default '',
  language text not null default 'bilingual' check (language in ('en', 'hi', 'bilingual')),
  followers_count integer not null default 0 check (followers_count >= 0),
  stories_count integer not null default 0 check (stories_count >= 0),
  verified boolean not null default false,
  accent_palette text not null default '#E5A93C',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_creators_owner_uid on public.creators (owner_uid);
create unique index if not exists idx_creators_name_lower_unique on public.creators (lower(btrim(name)));
create unique index if not exists idx_creators_handle_lower_unique on public.creators (lower(btrim(handle)));

-- -----------------------------------------------------------------------------
-- 3. STORIES & EPISODES
-- -----------------------------------------------------------------------------
create table if not exists public.stories (
  id text primary key default ('story-' || gen_random_uuid()::text),
  folder_id text unique,
  slug text not null,
  title text not null,
  title_hi text not null,
  synopsis text not null default '',
  synopsis_hi text not null default '',
  genre_id text not null default 'mythology',
  language text not null default 'bilingual' check (language in ('en', 'hi', 'bilingual')),
  creator_id text not null default '',
  creator_owner_uid uuid references auth.users(id) on delete set null,
  creator_name text not null default '',
  cover_url text,
  backdrop_url text,
  cover_theme text not null default 'mythology-gold',
  rating numeric(3, 2) not null default 0,
  total_plays integer not null default 0 check (total_plays >= 0),
  episode_count integer not null default 0 check (episode_count >= 0),
  is_trending boolean not null default false,
  is_editors_pick boolean not null default false,
  is_popular boolean not null default false,
  is_featured boolean not null default false,
  visibility text not null default 'draft' check (visibility in ('published', 'draft', 'archived')),
  format text not null default 'audio' check (format in ('audio', 'video', 'hybrid')),
  is_interactive boolean not null default false,
  price_override_coins integer check (price_override_coins is null or (price_override_coins >= 0 and price_override_coins <= 100000)),
  is_deleted boolean not null default false,
  deleted_at timestamptz,
  deleted_by_uid uuid references auth.users(id) on delete set null,
  published_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_stories_visibility_plays on public.stories (visibility, total_plays desc) where is_deleted = false;
create index if not exists idx_stories_creator_owner on public.stories (creator_owner_uid);
create index if not exists idx_stories_genre on public.stories (genre_id);

create table if not exists public.episodes (
  id text primary key default ('ep-' || gen_random_uuid()::text),
  story_id text not null references public.stories(id) on delete cascade,
  creator_owner_uid uuid references auth.users(id) on delete set null,
  episode_number integer not null check (episode_number >= 1 and episode_number <= 1000),
  title text not null,
  title_hi text not null,
  description text not null default '',
  description_hi text not null default '',
  duration_sec integer not null default 180 check (duration_sec >= 1 and duration_sec <= 86400),
  price_stars integer not null default 0 check (price_stars >= 0 and price_stars <= 100000),
  is_paid boolean generated always as (price_stars > 0) stored,
  media_ref jsonb not null,
  audio_ref jsonb,
  video_media_ref jsonb,
  choice_point jsonb,
  is_ending boolean not null default false,
  is_deleted boolean not null default false,
  soft_delete_tag text,
  deleted_at timestamptz,
  deleted_by_uid uuid references auth.users(id) on delete set null,
  published_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_episodes_story_num on public.episodes (story_id, episode_number);
create index if not exists idx_episodes_creator_owner on public.episodes (creator_owner_uid);

-- -----------------------------------------------------------------------------
-- 4. SITE SETTINGS, ECONOMY SETTINGS & STAR PACKAGES
-- -----------------------------------------------------------------------------
create table if not exists public.site_settings (
  id text primary key default 'main',
  branding jsonb not null default '{}'::jsonb,
  footer jsonb not null default '{}'::jsonb,
  hero_banners jsonb not null default '[]'::jsonb,
  homepage_sections jsonb not null default '[]'::jsonb,
  languages jsonb not null default '[]'::jsonb,
  default_language text not null default 'en',
  legal_pages jsonb not null default '{}'::jsonb,
  updated_by_uid uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);

create table if not exists public.economy_settings (
  id text primary key default 'economy',
  daily_free_enabled boolean not null default true,
  daily_free_limit integer not null default 1 check (daily_free_limit >= 0 and daily_free_limit <= 20),
  updated_by_uid uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);

create table if not exists public.coin_packages (
  id text primary key,
  name text not null,
  name_hi text,
  coins integer not null check (coins >= 1 and coins <= 1000000),
  bonus_coins integer not null default 0 check (bonus_coins >= 0 and bonus_coins <= 1000000),
  price_inr numeric(10, 2) not null check (price_inr >= 0 and price_inr <= 1000000),
  active boolean not null default true,
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_coin_packages_active_sort on public.coin_packages (active, sort_order);

-- -----------------------------------------------------------------------------
-- 5. LISTENER ACTIVITY (HISTORY, BOOKMARKS, INTERACTIVE CHOICES, DAILY UNLOCKS)
-- -----------------------------------------------------------------------------
create table if not exists public.listening_history (
  id text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  story_id text not null,
  story_owner_uid uuid,
  episode_id text not null,
  episode_number integer not null default 1 check (episode_number >= 1),
  position_sec integer not null default 0 check (position_sec >= 0),
  duration_sec integer not null default 1 check (duration_sec >= 1),
  completed boolean not null default false,
  updated_at timestamptz not null default now(),
  unique (user_id, episode_id)
);

create index if not exists idx_listening_history_user on public.listening_history (user_id, updated_at desc);
create index if not exists idx_listening_history_story_owner on public.listening_history (story_owner_uid);

create table if not exists public.bookmarks (
  id text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  target_type text not null check (target_type in ('story_bookmark', 'story_favorite', 'creator_follow')),
  target_id text not null,
  created_at timestamptz not null default now(),
  unique (user_id, target_type, target_id)
);

create index if not exists idx_bookmarks_user on public.bookmarks (user_id, created_at desc);

create table if not exists public.story_choices (
  id text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  story_id text not null,
  episode_id text not null,
  choice_point_id text not null,
  option_id text not null,
  option_label_en text not null,
  option_label_hi text not null,
  next_episode_id text not null,
  chosen_at timestamptz not null default now(),
  unique (user_id, story_id, episode_id)
);

create index if not exists idx_story_choices_user on public.story_choices (user_id, chosen_at asc);

create table if not exists public.daily_unlocks (
  id text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  story_id text not null,
  episode_id text not null,
  unlock_date text not null,
  created_at timestamptz not null default now(),
  unique (user_id, episode_id)
);

create index if not exists idx_daily_unlocks_user_date on public.daily_unlocks (user_id, unlock_date);

create table if not exists public.creator_requests (
  id uuid primary key references auth.users(id) on delete cascade,
  user_id uuid not null unique references auth.users(id) on delete cascade,
  user_email text not null,
  user_name text not null,
  studio_name text not null,
  handle text not null,
  language text not null default 'bilingual' check (language in ('en', 'hi', 'bilingual')),
  pitch text not null,
  sample_link text,
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  review_note text,
  reviewed_by_uid uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_creator_requests_status on public.creator_requests (status, created_at desc);
create unique index if not exists idx_creator_requests_active_name_unique on public.creator_requests (lower(btrim(studio_name))) where status in ('pending', 'approved');
create unique index if not exists idx_creator_requests_active_handle_unique on public.creator_requests (lower(btrim(handle))) where status in ('pending', 'approved');

-- -----------------------------------------------------------------------------
-- 6. SERVER-AUTHORITATIVE ECONOMY (WALLETS, TRANSACTIONS, UNLOCKS)
-- -----------------------------------------------------------------------------
create table if not exists public.wallets (
  user_id uuid primary key references auth.users(id) on delete cascade,
  stars integer not null default 0 check (stars >= 0),
  lifetime_purchased integer not null default 0 check (lifetime_purchased >= 0),
  lifetime_spent integer not null default 0 check (lifetime_spent >= 0),
  updated_at timestamptz not null default now()
);

create table if not exists public.transactions (
  id text primary key default ('tx_' || gen_random_uuid()::text),
  user_id uuid not null references auth.users(id) on delete cascade,
  type text not null check (type in ('purchase', 'spend', 'admin_adjust', 'bonus', 'refund')),
  stars integer not null,
  balance_after integer not null check (balance_after >= 0),
  amount_inr numeric(10, 2),
  razorpay_order_id text,
  razorpay_payment_id text unique,
  episode_id text,
  story_id text,
  creator_id text,
  note text not null default '',
  created_at timestamptz not null default now()
);

create index if not exists idx_transactions_user_created on public.transactions (user_id, created_at desc);
create index if not exists idx_transactions_created on public.transactions (created_at desc);

create table if not exists public.unlocks (
  id text primary key default ('unl_' || gen_random_uuid()::text),
  user_id uuid not null references auth.users(id) on delete cascade,
  episode_id text not null references public.episodes(id) on delete cascade,
  story_id text not null,
  creator_id text not null default '',
  price_paid_stars integer not null default 0 check (price_paid_stars >= 0),
  transaction_id text,
  unlocked_at timestamptz not null default now(),
  unique (user_id, episode_id)
);

create index if not exists idx_unlocks_user on public.unlocks (user_id, unlocked_at desc);

-- -----------------------------------------------------------------------------
-- 7. SINGLE-DEVICE SESSIONS, SESSION LOGS & ADMIN AUDIT LOGS
-- -----------------------------------------------------------------------------
create table if not exists public.sessions (
  user_id uuid primary key references auth.users(id) on delete cascade,
  session_id text not null,
  device_info jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

create table if not exists public.session_logs (
  id text primary key default ('sess_' || gen_random_uuid()::text),
  user_id uuid not null references auth.users(id) on delete cascade,
  device_id text,
  device_info jsonb,
  event_type text not null,
  warning_count_after integer not null default 0,
  banned_after boolean not null default false,
  note text not null default '',
  created_at timestamptz not null default now()
);

create index if not exists idx_session_logs_user_created on public.session_logs (user_id, created_at desc);

create table if not exists public.audit_logs (
  id text primary key default ('audit_' || gen_random_uuid()::text),
  admin_id uuid references auth.users(id) on delete set null,
  admin_email text not null default '',
  action text not null,
  target text not null,
  target_id text not null default '',
  details jsonb not null default '{}'::jsonb,
  summary text not null default '',
  created_at timestamptz not null default now()
);

create index if not exists idx_audit_logs_created on public.audit_logs (created_at desc);

-- -----------------------------------------------------------------------------
-- 8. SECURITY DEFINER ROLE HELPERS (AVOID RLS RECURSION)
-- -----------------------------------------------------------------------------
create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.profiles p
    where p.id = auth.uid()
      and p.role = 'admin'
      and p.banned = false
      and p.is_disabled = false
  );
$$;

create or replace function public.is_creator()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.profiles p
    where p.id = auth.uid()
      and p.role in ('creator', 'admin')
      and p.banned = false
      and p.is_disabled = false
  );
$$;

create or replace function public.is_not_banned()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.profiles p
    where p.id = auth.uid()
      and p.banned = false
      and p.is_disabled = false
  );
$$;

-- -----------------------------------------------------------------------------
-- 9. TRIGGERS: NEW USER PROVISIONING & IMMUTABLE-COLUMN GUARDS
-- -----------------------------------------------------------------------------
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
    v_candidate := (1 + (get_byte(v_bytes, 0) % 9))::text;
    for v_i in 1..10 loop
      v_candidate := v_candidate || (get_byte(v_bytes, v_i) % 10)::text;
    end loop;
    if v_candidate ~ '^([0-9])\1{10}$' then
      continue;
    end if;
    if not exists (select 1 from public.profiles where user_code = v_candidate) then
      return v_candidate;
    end if;
  end loop;
end;
$$;

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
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

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- Guard: non-admin profile updates can NEVER modify role, banned, is_disabled, warning_count, ban_reason, banned_at
create or replace function public.guard_profile_self_update()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  -- Service role (auth.uid() is null in service_role context) and admins have full update rights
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

drop trigger if exists trg_guard_profile_self_update on public.profiles;
create trigger trg_guard_profile_self_update
  before update on public.profiles
  for each row execute function public.guard_profile_self_update();

-- Guard: non-admin creators cannot change episode price_stars after creation
create or replace function public.guard_episode_price_lock()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null or public.is_admin() then
    new.updated_at := now();
    return new;
  end if;

  if new.price_stars is distinct from old.price_stars then
    raise exception 'Permission denied: episode price is locked after upload.';
  end if;

  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists trg_guard_episode_price_lock on public.episodes;
create trigger trg_guard_episode_price_lock
  before update on public.episodes
  for each row execute function public.guard_episode_price_lock();

-- Guard: creator studio name, handle, and folder_slug are permanently locked after approval
create or replace function public.guard_creator_identity_lock()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null or public.is_admin() then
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

drop trigger if exists trg_guard_creator_identity_lock on public.creators;
create trigger trg_guard_creator_identity_lock
  before update on public.creators
  for each row execute function public.guard_creator_identity_lock();

-- Guard: story folder_id is immutable once assigned
create or replace function public.guard_story_folder_id_lock()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if old.folder_id is not null and new.folder_id is distinct from old.folder_id then
    raise exception 'Story folder_id is immutable once assigned.';
  end if;
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists trg_guard_story_folder_id_lock on public.stories;
create trigger trg_guard_story_folder_id_lock
  before update on public.stories
  for each row execute function public.guard_story_folder_id_lock();

-- Creator soft-delete RPC: hides episode, adds _dot tag, renumbers, notifies Admin via audit_logs
create or replace function public.creator_soft_delete_episode(p_episode_id text)
returns jsonb
language plpgsql
security definer
set search_path = public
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
  set is_deleted = true, deleted_at = now(), deleted_by_uid = v_uid, soft_delete_tag = '_dot', updated_at = now()
  where id = p_episode_id;
  for v_rem in
    select id from public.episodes where story_id = v_ep.story_id and is_deleted = false order by episode_number asc, created_at asc
  loop
    v_idx := v_idx + 1;
    update public.episodes set episode_number = v_idx, updated_at = now() where id = v_rem.id and episode_number is distinct from v_idx;
  end loop;
  v_remaining := v_idx;
  update public.stories set episode_count = v_remaining, updated_at = now() where id = v_ep.story_id;
  insert into public.audit_logs (admin_id, admin_email, action, target, target_id, details, summary)
  values (
    v_uid,
    coalesce(v_profile.email, ''),
    'episode_soft_delete',
    'episode',
    v_ep.id,
    jsonb_build_object(
      'softDeleteTag', '_dot', 'storyId', v_story.id, 'storyTitle', v_story.title,
      'episodeNumber', v_ep.episode_number, 'episodeTitle', v_ep.title,
      'creatorName', v_story.creator_name, 'creatorUserCode', coalesce(v_profile.user_code, ''),
      'audioPath', v_audio_path, 'videoPath', v_video_path, 'b2Action', 'kept_in_bucket_app_tag_only'
    ),
    format('Creator soft-deleted Ep %s "%s" from "%s" [_dot — B2 file kept for admin review]',
      v_ep.episode_number, v_ep.title, v_story.title)
  );
  return jsonb_build_object('ok', true, 'episodeId', v_ep.id, 'softDeleteTag', '_dot', 'remainingEpisodes', v_remaining);
end;
$$;
revoke all on function public.creator_soft_delete_episode(text) from public;
grant execute on function public.creator_soft_delete_episode(text) to authenticated;

-- -----------------------------------------------------------------------------
-- 10. ROW LEVEL SECURITY (ENABLED ON EVERY TABLE)
-- -----------------------------------------------------------------------------
alter table public.profiles enable row level security;
alter table public.categories enable row level security;
alter table public.creators enable row level security;
alter table public.stories enable row level security;
alter table public.episodes enable row level security;
alter table public.site_settings enable row level security;
alter table public.economy_settings enable row level security;
alter table public.coin_packages enable row level security;
alter table public.listening_history enable row level security;
alter table public.bookmarks enable row level security;
alter table public.story_choices enable row level security;
alter table public.daily_unlocks enable row level security;
alter table public.creator_requests enable row level security;
alter table public.wallets enable row level security;
alter table public.transactions enable row level security;
alter table public.unlocks enable row level security;
alter table public.sessions enable row level security;
alter table public.session_logs enable row level security;
alter table public.audit_logs enable row level security;

-- Explicit table-level privileges (required by PostgREST alongside RLS policies)
grant usage on schema public to anon, authenticated, service_role;
grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;

grant execute on function public.is_admin() to anon, authenticated;
grant execute on function public.is_creator() to anon, authenticated;
grant execute on function public.is_not_banned() to anon, authenticated;

-- Public catalog & site config read access (RLS restricts to published/active rows)
grant select on
  public.categories,
  public.creators,
  public.stories,
  public.episodes,
  public.site_settings,
  public.economy_settings,
  public.coin_packages
to anon, authenticated;

-- Authenticated write access (enforced by RLS creator/admin/owner policies & triggers)
grant select, update on public.profiles to authenticated;
grant insert, update, delete on
  public.categories,
  public.creators,
  public.stories,
  public.episodes,
  public.site_settings,
  public.economy_settings,
  public.coin_packages
to authenticated;
grant select, insert, update, delete on
  public.listening_history,
  public.bookmarks,
  public.story_choices,
  public.daily_unlocks,
  public.creator_requests
to authenticated;
grant select, insert on public.audit_logs to authenticated;

-- Strictly read-only tables for clients (defense-in-depth alongside RLS)
revoke insert, update, delete on
  public.wallets,
  public.transactions,
  public.unlocks,
  public.sessions,
  public.session_logs
from anon, authenticated;
grant select on
  public.wallets,
  public.transactions,
  public.unlocks,
  public.sessions,
  public.session_logs
to authenticated;

-- PROFILES
drop policy if exists "profiles_select_own_or_admin" on public.profiles;
create policy "profiles_select_own_or_admin"
  on public.profiles for select
  using (auth.uid() = id or public.is_admin());

drop policy if exists "profiles_update_own_safe" on public.profiles;
create policy "profiles_update_own_safe"
  on public.profiles for update
  using (auth.uid() = id and banned = false and is_disabled = false)
  with check (
    auth.uid() = id
    and banned = false
    and is_disabled = false
  );

drop policy if exists "profiles_admin_all" on public.profiles;
create policy "profiles_admin_all"
  on public.profiles for all
  using (public.is_admin())
  with check (public.is_admin());

-- CATEGORIES (public read active; admin full write)
drop policy if exists "categories_public_read" on public.categories;
create policy "categories_public_read"
  on public.categories for select
  using (is_active = true or public.is_admin());

drop policy if exists "categories_admin_write" on public.categories;
create policy "categories_admin_write"
  on public.categories for all
  using (public.is_admin())
  with check (public.is_admin());

-- CREATORS (public read; creator updates own; admin full write)
drop policy if exists "creators_public_read" on public.creators;
create policy "creators_public_read"
  on public.creators for select
  using (true);

drop policy if exists "creators_owner_update" on public.creators;
create policy "creators_owner_update"
  on public.creators for update
  using (public.is_creator() and owner_uid = auth.uid())
  with check (public.is_creator() and owner_uid = auth.uid());

drop policy if exists "creators_admin_write" on public.creators;
create policy "creators_admin_write"
  on public.creators for all
  using (public.is_admin())
  with check (public.is_admin());

-- STORIES (anyone reads published non-deleted; creators read/write own; admins full access)
drop policy if exists "stories_public_read" on public.stories;
create policy "stories_public_read"
  on public.stories for select
  using (
    (visibility = 'published' and is_deleted = false)
    or creator_owner_uid = auth.uid()
    or public.is_admin()
  );

drop policy if exists "stories_creator_insert" on public.stories;
create policy "stories_creator_insert"
  on public.stories for insert
  with check (
    public.is_admin()
    or (public.is_creator() and creator_owner_uid = auth.uid())
  );

drop policy if exists "stories_creator_update" on public.stories;
create policy "stories_creator_update"
  on public.stories for update
  using (
    public.is_admin()
    or (public.is_creator() and creator_owner_uid = auth.uid())
  )
  with check (
    public.is_admin()
    or (public.is_creator() and creator_owner_uid = auth.uid())
  );

drop policy if exists "stories_creator_delete" on public.stories;
create policy "stories_creator_delete"
  on public.stories for delete
  using (
    public.is_admin()
    or (public.is_creator() and creator_owner_uid = auth.uid())
  );

-- EPISODES (anyone reads non-deleted episodes of published stories; creators read/write own; admins full access)
drop policy if exists "episodes_public_read" on public.episodes;
create policy "episodes_public_read"
  on public.episodes for select
  using (
    (
      is_deleted = false
      and exists (
        select 1 from public.stories s
        where s.id = episodes.story_id
          and s.visibility = 'published'
          and s.is_deleted = false
      )
    )
    or creator_owner_uid = auth.uid()
    or public.is_admin()
  );

drop policy if exists "episodes_creator_insert" on public.episodes;
create policy "episodes_creator_insert"
  on public.episodes for insert
  with check (
    public.is_admin()
    or (
      public.is_creator()
      and creator_owner_uid = auth.uid()
      and exists (
        select 1 from public.stories s
        where s.id = episodes.story_id
          and s.creator_owner_uid = auth.uid()
      )
    )
  );

drop policy if exists "episodes_creator_update" on public.episodes;
create policy "episodes_creator_update"
  on public.episodes for update
  using (
    public.is_admin()
    or (public.is_creator() and creator_owner_uid = auth.uid())
  )
  with check (
    public.is_admin()
    or (public.is_creator() and creator_owner_uid = auth.uid())
  );

drop policy if exists "episodes_creator_delete" on public.episodes;
create policy "episodes_creator_delete"
  on public.episodes for delete
  using (
    public.is_admin()
    or (public.is_creator() and creator_owner_uid = auth.uid())
  );

-- SITE SETTINGS, ECONOMY SETTINGS & COIN PACKAGES (public read; admin write)
drop policy if exists "site_settings_public_read" on public.site_settings;
create policy "site_settings_public_read"
  on public.site_settings for select
  using (true);

drop policy if exists "site_settings_admin_write" on public.site_settings;
create policy "site_settings_admin_write"
  on public.site_settings for all
  using (public.is_admin())
  with check (public.is_admin());

drop policy if exists "economy_settings_public_read" on public.economy_settings;
create policy "economy_settings_public_read"
  on public.economy_settings for select
  using (true);

drop policy if exists "economy_settings_admin_write" on public.economy_settings;
create policy "economy_settings_admin_write"
  on public.economy_settings for all
  using (public.is_admin())
  with check (public.is_admin());

drop policy if exists "coin_packages_public_read" on public.coin_packages;
create policy "coin_packages_public_read"
  on public.coin_packages for select
  using (active = true or public.is_admin());

drop policy if exists "coin_packages_admin_write" on public.coin_packages;
create policy "coin_packages_admin_write"
  on public.coin_packages for all
  using (public.is_admin())
  with check (public.is_admin());

-- LISTENING HISTORY (own read/write; creator reads analytics for own stories; admin reads all)
drop policy if exists "listening_history_select" on public.listening_history;
create policy "listening_history_select"
  on public.listening_history for select
  using (
    user_id = auth.uid()
    or (public.is_creator() and story_owner_uid = auth.uid())
    or public.is_admin()
  );

drop policy if exists "listening_history_write_own" on public.listening_history;
create policy "listening_history_write_own"
  on public.listening_history for all
  using (user_id = auth.uid() and public.is_not_banned())
  with check (user_id = auth.uid() and public.is_not_banned());

-- BOOKMARKS (own read/write only)
drop policy if exists "bookmarks_own_all" on public.bookmarks;
create policy "bookmarks_own_all"
  on public.bookmarks for all
  using (user_id = auth.uid() and public.is_not_banned())
  with check (user_id = auth.uid() and public.is_not_banned());

-- STORY CHOICES (own read/write only)
drop policy if exists "story_choices_own_all" on public.story_choices;
create policy "story_choices_own_all"
  on public.story_choices for all
  using (user_id = auth.uid() and public.is_not_banned())
  with check (user_id = auth.uid() and public.is_not_banned());

-- DAILY UNLOCKS (own read/write; admin read)
drop policy if exists "daily_unlocks_own_all" on public.daily_unlocks;
create policy "daily_unlocks_own_all"
  on public.daily_unlocks for all
  using ((user_id = auth.uid() and public.is_not_banned()) or public.is_admin())
  with check (user_id = auth.uid() and public.is_not_banned());

-- CREATOR REQUESTS (own read/insert/resubmit; admin full access)
drop policy if exists "creator_requests_select" on public.creator_requests;
create policy "creator_requests_select"
  on public.creator_requests for select
  using (user_id = auth.uid() or public.is_admin());

drop policy if exists "creator_requests_insert_own" on public.creator_requests;
create policy "creator_requests_insert_own"
  on public.creator_requests for insert
  with check (user_id = auth.uid() and id = auth.uid() and status = 'pending' and public.is_not_banned());

drop policy if exists "creator_requests_update_own_rejected" on public.creator_requests;
create policy "creator_requests_update_own_rejected"
  on public.creator_requests for update
  using (user_id = auth.uid() and status = 'rejected' and public.is_not_banned())
  with check (user_id = auth.uid() and status = 'pending');

drop policy if exists "creator_requests_admin_all" on public.creator_requests;
create policy "creator_requests_admin_all"
  on public.creator_requests for all
  using (public.is_admin())
  with check (public.is_admin());

-- WALLETS (STRICTLY READ-ONLY FROM CLIENT — NEVER WRITABLE BY ANON OR AUTHENTICATED)
drop policy if exists "wallets_select_own_or_admin" on public.wallets;
create policy "wallets_select_own_or_admin"
  on public.wallets for select
  using (user_id = auth.uid() or public.is_admin());

-- TRANSACTIONS (STRICTLY READ-ONLY FROM CLIENT — NEVER WRITABLE BY ANON OR AUTHENTICATED)
drop policy if exists "transactions_select_own_or_admin" on public.transactions;
create policy "transactions_select_own_or_admin"
  on public.transactions for select
  using (user_id = auth.uid() or public.is_admin());

-- UNLOCKS (STRICTLY READ-ONLY FROM CLIENT — NEVER WRITABLE BY ANON OR AUTHENTICATED)
drop policy if exists "unlocks_select_own_or_admin" on public.unlocks;
create policy "unlocks_select_own_or_admin"
  on public.unlocks for select
  using (user_id = auth.uid() or public.is_admin());

-- SESSIONS (own read or admin read; server writes via service_role)
drop policy if exists "sessions_select_own_or_admin" on public.sessions;
create policy "sessions_select_own_or_admin"
  on public.sessions for select
  using (user_id = auth.uid() or public.is_admin());

-- SESSION LOGS (admin read only; server writes via service_role)
drop policy if exists "session_logs_admin_read" on public.session_logs;
create policy "session_logs_admin_read"
  on public.session_logs for select
  using (public.is_admin());

-- AUDIT LOGS (admin read/insert only; server writes via service_role)
drop policy if exists "audit_logs_admin_read" on public.audit_logs;
create policy "audit_logs_admin_read"
  on public.audit_logs for select
  using (public.is_admin());

drop policy if exists "audit_logs_admin_insert" on public.audit_logs;
create policy "audit_logs_admin_insert"
  on public.audit_logs for insert
  with check (public.is_admin() and admin_id = auth.uid());

-- -----------------------------------------------------------------------------
-- 11. SERVER-ONLY ATOMIC SQL FUNCTIONS (CALLED ONLY WITH SERVICE ROLE KEY)
-- -----------------------------------------------------------------------------

-- 11a. credit_stars: atomic, idempotent Razorpay star crediting
create or replace function public.credit_stars(
  p_user uuid,
  p_stars integer,
  p_amount_inr numeric,
  p_order_id text,
  p_payment_id text,
  p_note text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_wallet public.wallets%rowtype;
  v_existing_tx public.transactions%rowtype;
  v_new_balance integer;
  v_tx_id text;
  v_tx_row public.transactions%rowtype;
begin
  if p_user is null then
    raise exception 'p_user is required';
  end if;
  if p_stars is null or p_stars <= 0 then
    raise exception 'p_stars must be a positive integer';
  end if;
  if p_payment_id is null or trim(p_payment_id) = '' then
    raise exception 'p_payment_id is required';
  end if;

  -- Ensure wallet row exists and lock it for update
  insert into public.wallets (user_id, stars, lifetime_purchased, lifetime_spent)
  values (p_user, 0, 0, 0)
  on conflict (user_id) do nothing;

  select * into v_wallet
  from public.wallets
  where user_id = p_user
  for update;

  -- Idempotency check on UNIQUE razorpay_payment_id
  select * into v_existing_tx
  from public.transactions
  where razorpay_payment_id = trim(p_payment_id)
  limit 1;

  if found then
    return jsonb_build_object(
      'status', 'already_processed',
      'wallet', jsonb_build_object(
        'uid', v_wallet.user_id,
        'balance', v_wallet.stars,
        'lifetimePurchased', v_wallet.lifetime_purchased,
        'lifetimeSpent', v_wallet.lifetime_spent,
        'updatedAt', floor(extract(epoch from v_wallet.updated_at) * 1000)
      ),
      'transaction', jsonb_build_object(
        'id', v_existing_tx.id,
        'uid', v_existing_tx.user_id,
        'type', v_existing_tx.type,
        'amount', v_existing_tx.stars,
        'balanceAfter', v_existing_tx.balance_after,
        'episodeId', v_existing_tx.episode_id,
        'storyId', v_existing_tx.story_id,
        'creatorId', v_existing_tx.creator_id,
        'createdAt', floor(extract(epoch from v_existing_tx.created_at) * 1000),
        'note', v_existing_tx.note
      )
    );
  end if;

  v_new_balance := v_wallet.stars + p_stars;
  v_tx_id := 'rzp_' || regexp_replace(trim(p_payment_id), '[^a-zA-Z0-9_-]', '', 'g');

  insert into public.transactions (
    id,
    user_id,
    type,
    stars,
    balance_after,
    amount_inr,
    razorpay_order_id,
    razorpay_payment_id,
    note
  )
  values (
    v_tx_id,
    p_user,
    'purchase',
    p_stars,
    v_new_balance,
    p_amount_inr,
    nullif(trim(coalesce(p_order_id, '')), ''),
    trim(p_payment_id),
    coalesce(nullif(trim(coalesce(p_note, '')), ''), 'Razorpay payment ' || trim(p_payment_id))
  )
  on conflict (razorpay_payment_id) do nothing
  returning * into v_tx_row;

  -- Safety net for simultaneous race on unique constraint
  if v_tx_row.id is null then
    select * into v_existing_tx
    from public.transactions
    where razorpay_payment_id = trim(p_payment_id)
    limit 1;

    return jsonb_build_object(
      'status', 'already_processed',
      'wallet', jsonb_build_object(
        'uid', v_wallet.user_id,
        'balance', v_wallet.stars,
        'lifetimePurchased', v_wallet.lifetime_purchased,
        'lifetimeSpent', v_wallet.lifetime_spent,
        'updatedAt', floor(extract(epoch from v_wallet.updated_at) * 1000)
      ),
      'transaction', case when v_existing_tx.id is not null then jsonb_build_object(
        'id', v_existing_tx.id,
        'uid', v_existing_tx.user_id,
        'type', v_existing_tx.type,
        'amount', v_existing_tx.stars,
        'balanceAfter', v_existing_tx.balance_after,
        'episodeId', v_existing_tx.episode_id,
        'storyId', v_existing_tx.story_id,
        'creatorId', v_existing_tx.creator_id,
        'createdAt', floor(extract(epoch from v_existing_tx.created_at) * 1000),
        'note', v_existing_tx.note
      ) else null end
    );
  end if;

  update public.wallets
  set
    stars = v_new_balance,
    lifetime_purchased = v_wallet.lifetime_purchased + p_stars,
    updated_at = now()
  where user_id = p_user
  returning * into v_wallet;

  return jsonb_build_object(
    'status', 'credited',
    'wallet', jsonb_build_object(
      'uid', v_wallet.user_id,
      'balance', v_wallet.stars,
      'lifetimePurchased', v_wallet.lifetime_purchased,
      'lifetimeSpent', v_wallet.lifetime_spent,
      'updatedAt', floor(extract(epoch from v_wallet.updated_at) * 1000)
    ),
    'transaction', jsonb_build_object(
      'id', v_tx_row.id,
      'uid', v_tx_row.user_id,
      'type', v_tx_row.type,
      'amount', v_tx_row.stars,
      'balanceAfter', v_tx_row.balance_after,
      'episodeId', v_tx_row.episode_id,
      'storyId', v_tx_row.story_id,
      'creatorId', v_tx_row.creator_id,
      'createdAt', floor(extract(epoch from v_tx_row.created_at) * 1000),
      'note', v_tx_row.note
    )
  );
end;
$$;

-- 11b. unlock_episode: atomic FOR UPDATE wallet deduction + unlock + spend ledger
create or replace function public.unlock_episode(
  p_user uuid,
  p_episode text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_wallet public.wallets%rowtype;
  v_episode public.episodes%rowtype;
  v_story public.stories%rowtype;
  v_existing_unlock public.unlocks%rowtype;
  v_effective_price integer;
  v_new_balance integer;
  v_creator_id text;
  v_tx_id text;
  v_tx_row public.transactions%rowtype;
  v_unlock_row public.unlocks%rowtype;
begin
  if p_user is null or p_episode is null or trim(p_episode) = '' then
    return jsonb_build_object('status', 'invalid_request', 'error', 'User and episode are required.');
  end if;

  select * into v_episode
  from public.episodes
  where id = trim(p_episode)
    and is_deleted = false;

  if not found then
    return jsonb_build_object('status', 'episode_not_found', 'error', 'Episode not found.');
  end if;

  select * into v_story
  from public.stories
  where id = v_episode.story_id;

  -- Honor Admin story-level price override if set
  if found and v_story.price_override_coins is not null then
    v_effective_price := greatest(0, v_story.price_override_coins);
  else
    v_effective_price := greatest(0, v_episode.price_stars);
  end if;

  -- Ensure wallet exists and lock row FOR UPDATE
  insert into public.wallets (user_id, stars, lifetime_purchased, lifetime_spent)
  values (p_user, 0, 0, 0)
  on conflict (user_id) do nothing;

  select * into v_wallet
  from public.wallets
  where user_id = p_user
  for update;

  if v_effective_price = 0 then
    return jsonb_build_object(
      'status', 'free_episode',
      'effectivePrice', 0,
      'wallet', jsonb_build_object(
        'uid', v_wallet.user_id,
        'balance', v_wallet.stars,
        'lifetimePurchased', v_wallet.lifetime_purchased,
        'lifetimeSpent', v_wallet.lifetime_spent,
        'updatedAt', floor(extract(epoch from v_wallet.updated_at) * 1000)
      )
    );
  end if;

  select * into v_existing_unlock
  from public.unlocks
  where user_id = p_user
    and episode_id = v_episode.id
  limit 1;

  if found then
    return jsonb_build_object(
      'status', 'already_unlocked',
      'effectivePrice', v_effective_price,
      'wallet', jsonb_build_object(
        'uid', v_wallet.user_id,
        'balance', v_wallet.stars,
        'lifetimePurchased', v_wallet.lifetime_purchased,
        'lifetimeSpent', v_wallet.lifetime_spent,
        'updatedAt', floor(extract(epoch from v_wallet.updated_at) * 1000)
      ),
      'unlock', jsonb_build_object(
        'id', v_existing_unlock.id,
        'uid', v_existing_unlock.user_id,
        'episodeId', v_existing_unlock.episode_id,
        'storyId', v_existing_unlock.story_id,
        'creatorId', v_existing_unlock.creator_id,
        'pricePaidCoins', v_existing_unlock.price_paid_stars,
        'transactionId', coalesce(v_existing_unlock.transaction_id, ''),
        'unlockedAt', floor(extract(epoch from v_existing_unlock.unlocked_at) * 1000)
      )
    );
  end if;

  if v_wallet.stars < v_effective_price then
    return jsonb_build_object(
      'status', 'insufficient_balance',
      'effectivePrice', v_effective_price,
      'currentBalance', v_wallet.stars,
      'shortfall', v_effective_price - v_wallet.stars,
      'error', format('You need %s stars to unlock this episode (short by %s stars).', v_effective_price, v_effective_price - v_wallet.stars)
    );
  end if;

  v_new_balance := v_wallet.stars - v_effective_price;
  v_creator_id := coalesce(nullif(v_story.creator_id, ''), v_episode.creator_owner_uid::text, '');
  v_tx_id := 'tx_spend_' || replace(gen_random_uuid()::text, '-', '');

  update public.wallets
  set
    stars = v_new_balance,
    lifetime_spent = v_wallet.lifetime_spent + v_effective_price,
    updated_at = now()
  where user_id = p_user
  returning * into v_wallet;

  insert into public.transactions (
    id,
    user_id,
    type,
    stars,
    balance_after,
    episode_id,
    story_id,
    creator_id,
    note
  )
  values (
    v_tx_id,
    p_user,
    'spend',
    -v_effective_price,
    v_new_balance,
    v_episode.id,
    v_episode.story_id,
    nullif(v_creator_id, ''),
    left('Unlocked Ep ' || v_episode.episode_number || ': ' || v_episode.title, 300)
  )
  returning * into v_tx_row;

  insert into public.unlocks (
    id,
    user_id,
    episode_id,
    story_id,
    creator_id,
    price_paid_stars,
    transaction_id
  )
  values (
    left(p_user::text || '_' || v_episode.id, 128),
    p_user,
    v_episode.id,
    v_episode.story_id,
    v_creator_id,
    v_effective_price,
    v_tx_row.id
  )
  returning * into v_unlock_row;

  return jsonb_build_object(
    'status', 'unlocked',
    'effectivePrice', v_effective_price,
    'wallet', jsonb_build_object(
      'uid', v_wallet.user_id,
      'balance', v_wallet.stars,
      'lifetimePurchased', v_wallet.lifetime_purchased,
      'lifetimeSpent', v_wallet.lifetime_spent,
      'updatedAt', floor(extract(epoch from v_wallet.updated_at) * 1000)
    ),
    'transaction', jsonb_build_object(
      'id', v_tx_row.id,
      'uid', v_tx_row.user_id,
      'type', v_tx_row.type,
      'amount', v_tx_row.stars,
      'balanceAfter', v_tx_row.balance_after,
      'episodeId', v_tx_row.episode_id,
      'storyId', v_tx_row.story_id,
      'creatorId', v_tx_row.creator_id,
      'createdAt', floor(extract(epoch from v_tx_row.created_at) * 1000),
      'note', v_tx_row.note
    ),
    'unlock', jsonb_build_object(
      'id', v_unlock_row.id,
      'uid', v_unlock_row.user_id,
      'episodeId', v_unlock_row.episode_id,
      'storyId', v_unlock_row.story_id,
      'creatorId', v_unlock_row.creator_id,
      'pricePaidCoins', v_unlock_row.price_paid_stars,
      'transactionId', coalesce(v_unlock_row.transaction_id, ''),
      'unlockedAt', floor(extract(epoch from v_unlock_row.unlocked_at) * 1000)
    )
  );
end;
$$;

-- 11c. admin_adjust_wallet: atomic FOR UPDATE admin star adjustment / bonus / refund
create or replace function public.admin_adjust_wallet(
  p_user uuid,
  p_type text,
  p_stars integer,
  p_note text,
  p_episode_id text default null,
  p_story_id text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_wallet public.wallets%rowtype;
  v_new_balance integer;
  v_tx_id text;
  v_tx_row public.transactions%rowtype;
begin
  if p_user is null then
    return jsonb_build_object('ok', false, 'error', 'Target user is required.');
  end if;
  if p_type not in ('admin_adjust', 'bonus', 'refund') then
    return jsonb_build_object('ok', false, 'error', 'Invalid adjustment type.');
  end if;
  if p_stars is null or p_stars = 0 or abs(p_stars) > 1000000 then
    return jsonb_build_object('ok', false, 'error', 'Adjustment amount must be a non-zero integer up to 1,000,000.');
  end if;
  if p_type in ('bonus', 'refund') and p_stars < 0 then
    return jsonb_build_object('ok', false, 'error', p_type || ' adjustments must be positive.');
  end if;
  if p_note is null or length(trim(p_note)) < 3 then
    return jsonb_build_object('ok', false, 'error', 'A written reason (minimum 3 characters) is required.');
  end if;

  insert into public.wallets (user_id, stars, lifetime_purchased, lifetime_spent)
  values (p_user, 0, 0, 0)
  on conflict (user_id) do nothing;

  select * into v_wallet
  from public.wallets
  where user_id = p_user
  for update;

  v_new_balance := v_wallet.stars + p_stars;
  if v_new_balance < 0 then
    return jsonb_build_object(
      'ok', false,
      'error', format('Deduction would make balance negative (current balance: %s stars).', v_wallet.stars)
    );
  end if;

  v_tx_id := 'tx_adm_' || replace(gen_random_uuid()::text, '-', '');

  update public.wallets
  set
    stars = v_new_balance,
    updated_at = now()
  where user_id = p_user
  returning * into v_wallet;

  insert into public.transactions (
    id,
    user_id,
    type,
    stars,
    balance_after,
    episode_id,
    story_id,
    note
  )
  values (
    v_tx_id,
    p_user,
    p_type,
    p_stars,
    v_new_balance,
    nullif(trim(coalesce(p_episode_id, '')), ''),
    nullif(trim(coalesce(p_story_id, '')), ''),
    left(trim(p_note), 300)
  )
  returning * into v_tx_row;

  return jsonb_build_object(
    'ok', true,
    'wallet', jsonb_build_object(
      'uid', v_wallet.user_id,
      'balance', v_wallet.stars,
      'lifetimePurchased', v_wallet.lifetime_purchased,
      'lifetimeSpent', v_wallet.lifetime_spent,
      'updatedAt', floor(extract(epoch from v_wallet.updated_at) * 1000)
    ),
    'transaction', jsonb_build_object(
      'id', v_tx_row.id,
      'uid', v_tx_row.user_id,
      'type', v_tx_row.type,
      'amount', v_tx_row.stars,
      'balanceAfter', v_tx_row.balance_after,
      'episodeId', v_tx_row.episode_id,
      'storyId', v_tx_row.story_id,
      'creatorId', v_tx_row.creator_id,
      'createdAt', floor(extract(epoch from v_tx_row.created_at) * 1000),
      'note', v_tx_row.note
    )
  );
end;
$$;

-- STRICT PERMISSIONS: Revoke direct RPC execution from PUBLIC, anon, and authenticated.
-- Only the server using SUPABASE_SERVICE_ROLE_KEY (service_role) may execute these functions.
revoke all on function public.credit_stars(uuid, integer, numeric, text, text, text) from public, anon, authenticated;
grant execute on function public.credit_stars(uuid, integer, numeric, text, text, text) to service_role;

revoke all on function public.unlock_episode(uuid, text) from public, anon, authenticated;
grant execute on function public.unlock_episode(uuid, text) to service_role;

revoke all on function public.admin_adjust_wallet(uuid, text, integer, text, text, text) from public, anon, authenticated;
grant execute on function public.admin_adjust_wallet(uuid, text, integer, text, text, text) to service_role;

-- -----------------------------------------------------------------------------
-- 12. DEFAULT SEED DATA (SAFE IDEMPOTENT DEFAULTS FOR ECONOMY & CATEGORIES)
-- -----------------------------------------------------------------------------
insert into public.economy_settings (id, daily_free_enabled, daily_free_limit)
values ('economy', true, 1)
on conflict (id) do nothing;

insert into public.coin_packages (id, name, name_hi, coins, bonus_coins, price_inr, active, sort_order)
values
  ('pkg-starter-50', 'Starter Pack', 'स्टार्टर पैक', 50, 0, 49, true, 1),
  ('pkg-popular-150', 'Storyteller Pack', 'स्टोरीटेलर पैक', 150, 20, 129, true, 2),
  ('pkg-binge-400', 'Binge Pack', 'बिंज पैक', 400, 80, 299, true, 3),
  ('pkg-patron-1000', 'Patron Vault', 'पैट्रन वॉल्ट', 1000, 250, 699, true, 4)
on conflict (id) do nothing;

insert into public.categories (id, slug, name_en, name_hi, description_en, description_hi, accent_hex, sort_order, is_active)
values
  ('mythology', 'mythology', 'Mythology', 'पौराणिक कथाएं', 'Timeless epics and sacred lore.', 'कालजयी महाकाव्य और पौराणिक गाथाएं।', '#E5A93C', 1, true),
  ('thriller', 'thriller', 'Thriller', 'थ्रिलर', 'Edge-of-your-seat suspense and twists.', 'रोमांचक सस्पेंस और अप्रत्याशित मोड़।', '#C95B48', 2, true),
  ('romance', 'romance', 'Romance', 'रोमांस', 'Heartfelt love stories across eras.', 'दिल को छू लेने वाली प्रेम कहानियां।', '#D47B8E', 3, true),
  ('horror', 'horror', 'Horror', 'हॉरर', 'Haunting midnight tales and folklore.', 'डरावनी मध्यरात्रि कथाएं और लोककथाएं।', '#9A5B3C', 4, true),
  ('mystery', 'mystery', 'Mystery', 'रहस्य', 'Secrets, detectives, and unsolved puzzles.', 'रहस्य, जासूस और अनसुलझी पहेलियां।', '#4D9A7F', 5, true),
  ('drama', 'drama', 'Drama', 'ड्रामा', 'Intimate family sagas and human stories.', 'गहरे पारिवारिक और मानवीय रिश्ते।', '#B8895A', 6, true),
  ('folklore', 'folklore', 'Folklore', 'लोककथाएं', 'Regional legends and village fables.', 'क्षेत्रीय दंतकथाएं और लोकगाथाएं।', '#C2634A', 7, true),
  ('scifi', 'scifi', 'Sci-Fi', 'साइंस फिक्शन', 'Futuristic worlds and cosmic journeys.', 'भविष्य की दुनिया और अंतरिक्ष यात्राएं।', '#6B7FD4', 8, true)
on conflict (id) do nothing;

-- -----------------------------------------------------------------------------
-- 13. REAL-TIME EPISODE COMMENTS & EMOJI REACTIONS
-- -----------------------------------------------------------------------------
create table if not exists public.episode_comments (
  id text primary key default ('cmt_' || replace(gen_random_uuid()::text, '-', '')),
  episode_id text not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  author_name text not null default 'Listener' check (char_length(author_name) between 1 and 80),
  author_initials text not null default 'DT' check (char_length(author_initials) between 1 and 4),
  author_avatar_url text,
  text text not null check (char_length(btrim(text)) between 2 and 500),
  created_at timestamptz not null default now()
);

create index if not exists idx_episode_comments_ep_created
  on public.episode_comments (episode_id, created_at desc);

create table if not exists public.episode_reactions (
  episode_id text not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  emoji text not null check (char_length(btrim(emoji)) between 1 and 16),
  updated_at timestamptz not null default now(),
  primary key (episode_id, user_id)
);

create index if not exists idx_episode_reactions_ep
  on public.episode_reactions (episode_id);

alter table public.episode_comments enable row level security;
alter table public.episode_reactions enable row level security;

grant select on public.episode_comments, public.episode_reactions to anon, authenticated;
grant insert, delete on public.episode_comments to authenticated;
grant insert, update, delete on public.episode_reactions to authenticated;

drop policy if exists "episode_comments_public_read" on public.episode_comments;
create policy "episode_comments_public_read"
  on public.episode_comments for select using (true);

drop policy if exists "episode_comments_insert_own" on public.episode_comments;
create policy "episode_comments_insert_own"
  on public.episode_comments for insert to authenticated
  with check (
    auth.uid() = user_id
    and exists (
      select 1 from public.profiles p
      where p.id = auth.uid() and p.banned = false and p.is_disabled = false
    )
  );

drop policy if exists "episode_comments_delete_own_or_admin" on public.episode_comments;
create policy "episode_comments_delete_own_or_admin"
  on public.episode_comments for delete to authenticated
  using (auth.uid() = user_id or public.is_admin());

drop policy if exists "episode_reactions_public_read" on public.episode_reactions;
create policy "episode_reactions_public_read"
  on public.episode_reactions for select using (true);

drop policy if exists "episode_reactions_insert_own" on public.episode_reactions;
create policy "episode_reactions_insert_own"
  on public.episode_reactions for insert to authenticated
  with check (
    auth.uid() = user_id
    and exists (
      select 1 from public.profiles p
      where p.id = auth.uid() and p.banned = false and p.is_disabled = false
    )
  );

drop policy if exists "episode_reactions_update_own" on public.episode_reactions;
create policy "episode_reactions_update_own"
  on public.episode_reactions for update to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists "episode_reactions_delete_own" on public.episode_reactions;
create policy "episode_reactions_delete_own"
  on public.episode_reactions for delete to authenticated
  using (auth.uid() = user_id or public.is_admin());

-- -----------------------------------------------------------------------------
-- 14. REALTIME PUBLICATION (LIVE ROLE UPDATES, SESSIONS & DISCUSSIONS)
-- -----------------------------------------------------------------------------
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    begin
      alter publication supabase_realtime add table public.profiles;
    exception when duplicate_object then
      null;
    end;
    begin
      alter publication supabase_realtime add table public.sessions;
    exception when duplicate_object then
      null;
    end;
    begin
      alter publication supabase_realtime add table public.episode_comments;
    exception when duplicate_object then
      null;
    end;
    begin
      alter publication supabase_realtime add table public.episode_reactions;
    exception when duplicate_object then
      null;
    end;
    begin
      alter publication supabase_realtime add table public.story_ratings;
    exception when duplicate_object then
      null;
    end;
    begin
      alter publication supabase_realtime add table public.creators;
    exception when duplicate_object then
      null;
    end;
    begin
      alter publication supabase_realtime add table public.stories;
    exception when duplicate_object then
      null;
    end;
  end if;
end $$;

-- -----------------------------------------------------------------------------
-- 15. LIVE 1-5 STAR RATINGS & CREATOR FOLLOWERS COUNT SYNC
-- -----------------------------------------------------------------------------
create table if not exists public.story_ratings (
  story_id text not null references public.stories(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  stars smallint not null check (stars between 1 and 5),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (story_id, user_id)
);

alter table public.stories
  add column if not exists rating_count integer not null default 0 check (rating_count >= 0);

alter table public.story_ratings enable row level security;

drop policy if exists "story_ratings_public_read" on public.story_ratings;
create policy "story_ratings_public_read"
  on public.story_ratings for select using (true);

drop policy if exists "story_ratings_own_insert" on public.story_ratings;
create policy "story_ratings_own_insert"
  on public.story_ratings for insert to authenticated
  with check (
    auth.uid() = user_id
    and exists (
      select 1 from public.profiles p
      where p.id = auth.uid()
        and coalesce(p.banned, false) = false
        and coalesce(p.is_disabled, false) = false
    )
  );

drop policy if exists "story_ratings_own_update" on public.story_ratings;
create policy "story_ratings_own_update"
  on public.story_ratings for update to authenticated
  using (auth.uid() = user_id)
  with check (
    auth.uid() = user_id
    and exists (
      select 1 from public.profiles p
      where p.id = auth.uid()
        and coalesce(p.banned, false) = false
        and coalesce(p.is_disabled, false) = false
    )
  );

drop policy if exists "story_ratings_own_delete" on public.story_ratings;
create policy "story_ratings_own_delete"
  on public.story_ratings for delete to authenticated
  using (auth.uid() = user_id or public.is_admin());

grant select on public.story_ratings to anon, authenticated;
grant insert, update, delete on public.story_ratings to authenticated;
create index if not exists idx_bookmarks_target_lookup on public.bookmarks (target_type, target_id);

