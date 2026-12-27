-- =============================================================================
-- Dhruv Tales — Live 1–5 Star Ratings & Real-Time Creator Follows Sync
-- Safe, additive, and idempotent. Run in Supabase SQL Editor.
-- =============================================================================

-- 1. User 1–5 star ratings per story (one rating per user per story, editable)
create table if not exists public.story_ratings (
  story_id text not null references public.stories(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  stars smallint not null check (stars between 1 and 5),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (story_id, user_id)
);

create index if not exists idx_story_ratings_story on public.story_ratings (story_id);
create index if not exists idx_story_ratings_user on public.story_ratings (user_id);

-- Track total rating count on stories cleanly (additive)
alter table public.stories
  add column if not exists rating_count integer not null default 0 check (rating_count >= 0);

-- 2. Strict Row Level Security on story_ratings
alter table public.story_ratings enable row level security;

drop policy if exists "story_ratings_public_read" on public.story_ratings;
create policy "story_ratings_public_read"
  on public.story_ratings for select
  using (true);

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

-- Explicit grants for Supabase PostgREST roles
grant select on public.story_ratings to anon, authenticated;
grant insert, update, delete on public.story_ratings to authenticated;

-- 3. Trigger: keep public.stories.rating (standard 1-5 avg) & rating_count synced automatically
create or replace function public.sync_story_rating_aggregate()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_story_id text;
  v_avg numeric(3, 2);
  v_cnt integer;
begin
  v_story_id := coalesce(NEW.story_id, OLD.story_id);

  select
    coalesce(round(avg(stars)::numeric, 2), 0),
    count(*)::integer
  into v_avg, v_cnt
  from public.story_ratings
  where story_id = v_story_id;

  update public.stories
  set
    rating = case when v_cnt > 0 then v_avg else 0 end,
    rating_count = v_cnt,
    updated_at = now()
  where id = v_story_id;

  return null;
end;
$$;

drop trigger if exists trg_story_ratings_sync_aggregate on public.story_ratings;
create trigger trg_story_ratings_sync_aggregate
  after insert or update or delete on public.story_ratings
  for each row execute function public.sync_story_rating_aggregate();

-- 4. Trigger: keep public.creators.followers_count synced in real time from public.bookmarks
create or replace function public.sync_creator_followers_count()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_creator_id text;
  v_cnt integer;
begin
  if TG_OP = 'INSERT' then
    if NEW.target_type <> 'creator_follow' then
      return null;
    end if;
    v_creator_id := NEW.target_id;
  elsif TG_OP = 'DELETE' then
    if OLD.target_type <> 'creator_follow' then
      return null;
    end if;
    v_creator_id := OLD.target_id;
  else
    -- UPDATE: recompute both old and new creator if target changed
    if OLD.target_type = 'creator_follow' then
      select count(*)::integer into v_cnt
      from public.bookmarks
      where target_type = 'creator_follow' and target_id = OLD.target_id;

      update public.creators
      set followers_count = v_cnt, updated_at = now()
      where id = OLD.target_id;
    end if;
    if NEW.target_type = 'creator_follow' then
      select count(*)::integer into v_cnt
      from public.bookmarks
      where target_type = 'creator_follow' and target_id = NEW.target_id;

      update public.creators
      set followers_count = v_cnt, updated_at = now()
      where id = NEW.target_id;
    end if;
    return null;
  end if;

  select count(*)::integer into v_cnt
  from public.bookmarks
  where target_type = 'creator_follow' and target_id = v_creator_id;

  update public.creators
  set followers_count = v_cnt, updated_at = now()
  where id = v_creator_id;

  return null;
end;
$$;

drop trigger if exists trg_bookmarks_sync_creator_followers on public.bookmarks;
create trigger trg_bookmarks_sync_creator_followers
  after insert or update or delete on public.bookmarks
  for each row execute function public.sync_creator_followers_count();

-- 5. Backfill exact real follower counts from existing creator_follow rows
update public.creators c
set followers_count = sub.cnt
from (
  select target_id as creator_id, count(*)::integer as cnt
  from public.bookmarks
  where target_type = 'creator_follow'
  group by target_id
) sub
where c.id = sub.creator_id;

update public.creators c
set followers_count = 0
where not exists (
  select 1 from public.bookmarks b
  where b.target_type = 'creator_follow' and b.target_id = c.id
) and c.followers_count <> 0;

-- Index to keep creator_follow counting instantaneous
create index if not exists idx_bookmarks_target_lookup
  on public.bookmarks (target_type, target_id);

-- 6. Safe public read RPC for live follower count + rating summary (works for guests too)
create or replace function public.get_story_social_summary(p_story_id text, p_creator_id text)
returns table (
  rating_avg numeric,
  rating_count integer,
  followers_count integer
)
language sql
security definer
stable
set search_path = public, pg_temp
as $$
  select
    coalesce((select round(avg(stars)::numeric, 2) from public.story_ratings where story_id = p_story_id), 0),
    coalesce((select count(*)::integer from public.story_ratings where story_id = p_story_id), 0),
    coalesce((select count(*)::integer from public.bookmarks where target_type = 'creator_follow' and target_id = p_creator_id), 0);
$$;

grant execute on function public.get_story_social_summary(text, text) to anon, authenticated;

-- 7. Enable Supabase Realtime broadcasting for live ratings, stories, and creator followers
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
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
