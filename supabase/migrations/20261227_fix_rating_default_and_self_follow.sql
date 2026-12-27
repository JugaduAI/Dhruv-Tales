-- =============================================================================
-- Dhruv Tales — Remove Default 4.5 Rating & Block Creator Self-Follow
-- Safe, additive, and idempotent. Run in Supabase SQL Editor.
-- =============================================================================

-- 1. Set stories.rating default to 0 so newly created unrated stories never
--    display a fake 4.5 rating.
alter table public.stories alter column rating set default 0;

-- 2. Reset stale 4.5 ratings ONLY on stories that have zero real user ratings.
do $$
begin
  if to_regclass('public.story_ratings') is not null then
    update public.stories s
    set rating = 0
    where s.rating = 4.5
      and not exists (
        select 1 from public.story_ratings r where r.story_id = s.id
      );
  else
    update public.stories
    set rating = 0
    where rating = 4.5;
  end if;
end $$;

-- 3. Prevent creators from following/subscribing to their own channel at the
--    database level (even if called directly via API).
create or replace function public.prevent_creator_self_follow()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if NEW.target_type = 'creator_follow' then
    if exists (
      select 1
      from public.creators c
      where c.id = NEW.target_id
        and c.owner_uid is not null
        and c.owner_uid = NEW.user_id
    ) then
      raise exception 'Creators cannot follow their own channel.'
        using errcode = 'check_violation';
    end if;
  end if;
  return NEW;
end;
$$;

drop trigger if exists trg_bookmarks_prevent_self_follow on public.bookmarks;
create trigger trg_bookmarks_prevent_self_follow
  before insert or update on public.bookmarks
  for each row execute function public.prevent_creator_self_follow();

-- 4. Remove any existing self-follow rows and recompute exact follower counts.
delete from public.bookmarks b
using public.creators c
where b.target_type = 'creator_follow'
  and b.target_id = c.id
  and c.owner_uid is not null
  and b.user_id = c.owner_uid;

update public.creators c
set followers_count = coalesce((
  select count(*)::integer
  from public.bookmarks b
  where b.target_type = 'creator_follow'
    and b.target_id = c.id
), 0);
