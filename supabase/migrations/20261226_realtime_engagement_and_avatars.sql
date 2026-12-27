-- =============================================================================
-- Dhruv Tales — Real-Time Episode Comments, Emoji Reactions & Avatars
-- Safe, additive, and idempotent. Run in Supabase SQL Editor.
-- =============================================================================

-- 1. Real-Time Episode Comments (everyone can read; signed-in non-banned can post)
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

create index if not exists idx_episode_comments_user
  on public.episode_comments (user_id);

-- 2. Real-Time Episode Emoji Reactions (1 active emoji per user per episode)
create table if not exists public.episode_reactions (
  episode_id text not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  emoji text not null check (char_length(btrim(emoji)) between 1 and 16),
  updated_at timestamptz not null default now(),
  primary key (episode_id, user_id)
);

create index if not exists idx_episode_reactions_ep
  on public.episode_reactions (episode_id);

-- 3. Row Level Security (RLS)
alter table public.episode_comments enable row level security;
alter table public.episode_reactions enable row level security;

grant select on public.episode_comments, public.episode_reactions to anon, authenticated;
grant insert, delete on public.episode_comments to authenticated;
grant insert, update, delete on public.episode_reactions to authenticated;

drop policy if exists "episode_comments_public_read" on public.episode_comments;
create policy "episode_comments_public_read"
  on public.episode_comments for select
  using (true);

drop policy if exists "episode_comments_insert_own" on public.episode_comments;
create policy "episode_comments_insert_own"
  on public.episode_comments for insert
  to authenticated
  with check (
    auth.uid() = user_id
    and exists (
      select 1 from public.profiles p
      where p.id = auth.uid() and p.banned = false and p.is_disabled = false
    )
  );

drop policy if exists "episode_comments_delete_own_or_admin" on public.episode_comments;
create policy "episode_comments_delete_own_or_admin"
  on public.episode_comments for delete
  to authenticated
  using (
    auth.uid() = user_id
    or public.is_admin()
  );

drop policy if exists "episode_reactions_public_read" on public.episode_reactions;
create policy "episode_reactions_public_read"
  on public.episode_reactions for select
  using (true);

drop policy if exists "episode_reactions_insert_own" on public.episode_reactions;
create policy "episode_reactions_insert_own"
  on public.episode_reactions for insert
  to authenticated
  with check (
    auth.uid() = user_id
    and exists (
      select 1 from public.profiles p
      where p.id = auth.uid() and p.banned = false and p.is_disabled = false
    )
  );

drop policy if exists "episode_reactions_update_own" on public.episode_reactions;
create policy "episode_reactions_update_own"
  on public.episode_reactions for update
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists "episode_reactions_delete_own" on public.episode_reactions;
create policy "episode_reactions_delete_own"
  on public.episode_reactions for delete
  to authenticated
  using (auth.uid() = user_id or public.is_admin());

-- 4. Guard custom avatar URL length on profiles (288x288 transparent WebP data URL or HTTPS/relative path)
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'profiles_avatar_url_len_chk'
      and conrelid = 'public.profiles'::regclass
  ) then
    alter table public.profiles
      add constraint profiles_avatar_url_len_chk
      check (avatar_url is null or char_length(avatar_url) <= 300000);
  end if;
end $$;

-- 5. Enable Supabase Realtime replication for live multi-user comments & reactions
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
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
  end if;
end $$;
