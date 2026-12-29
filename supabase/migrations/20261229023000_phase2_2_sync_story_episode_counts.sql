-- Phase 2.2: Keep public.stories.episode_count strictly in sync with active public.episodes
--
-- SAFETY NOTES:
--   * Idempotent: safe to re-run without duplicating triggers or altering episode data.
--   * Zero row deletions, zero N+1 loops (uses one single set-based reconciliation UPDATE).
--   * Does NOT recreate or re-run any Phase 2 or Phase 2.1 migration.
--   * Do NOT execute automatically — apply manually via Supabase SQL Editor or `supabase db push`.
--   * Rollback: supabase/rollback/20261229023000_phase2_2_sync_story_episode_counts_rollback.sql

create or replace function public.sync_story_episode_count(p_story_id text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer;
begin
  if p_story_id is null or btrim(p_story_id) = '' then
    return;
  end if;

  select count(*)::integer
    into v_count
  from public.episodes
  where story_id = p_story_id
    and is_deleted = false;

  -- Update only when value actually differs; harmless no-op during cascading story deletion
  update public.stories
     set episode_count = coalesce(v_count, 0),
         updated_at = now()
   where id = p_story_id
     and episode_count is distinct from coalesce(v_count, 0);
end;
$$;

create or replace function public.trg_sync_story_episode_count()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    perform public.sync_story_episode_count(new.story_id);
    return new;
  elsif tg_op = 'DELETE' then
    perform public.sync_story_episode_count(old.story_id);
    return old;
  elsif tg_op = 'UPDATE' then
    if old.story_id is distinct from new.story_id then
      perform public.sync_story_episode_count(old.story_id);
    end if;
    if (old.story_id is distinct from new.story_id)
       or (old.is_deleted is distinct from new.is_deleted) then
      perform public.sync_story_episode_count(new.story_id);
    end if;
    return new;
  end if;
  return null;
end;
$$;

-- Least privilege: internal trigger helpers do not need direct client RPC access
revoke all on function public.sync_story_episode_count(text) from public, anon, authenticated;
revoke all on function public.trg_sync_story_episode_count() from public, anon, authenticated;

drop trigger if exists trg_sync_story_episode_count on public.episodes;
create trigger trg_sync_story_episode_count
  after insert or update of is_deleted, story_id or delete
  on public.episodes
  for each row
  execute function public.trg_sync_story_episode_count();

-- One-time single set-based reconciliation for all existing stories (zero N+1 loops).
-- Fixes stale counts such as stories showing 2 episodes when only 1 active episode exists.
update public.stories s
   set episode_count = coalesce(counts.active_count, 0),
       updated_at = now()
  from (
    select st.id as story_id,
           count(e.id)::integer as active_count
      from public.stories st
      left join public.episodes e
        on e.story_id = st.id
       and e.is_deleted = false
     group by st.id
  ) counts
 where s.id = counts.story_id
   and s.episode_count is distinct from coalesce(counts.active_count, 0);
