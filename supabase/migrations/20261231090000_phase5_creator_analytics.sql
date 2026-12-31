-- Additive. Uses existing story_id and (story_id, episode_number) indexes.
begin;
create or replace function public.get_creator_story_analytics_v5(
  p_story_id text, p_page integer default 0
) returns jsonb language plpgsql stable security definer set search_path = pg_catalog
as $$
declare
  viewer uuid := auth.uid();
  tier text;
  owner_id uuid;
  result jsonb;
begin
  if viewer is null or public.is_not_banned() is not true or public.is_creator() is not true then
    raise exception 'forbidden' using errcode='42501';
  end if;
  if p_page is null or p_page not between 0 and 1000000 then
    raise exception 'invalid page' using errcode='22023';
  end if;
  select creator_owner_uid into owner_id from public.stories
    where id=p_story_id and is_deleted=false;
  if not found then raise exception 'forbidden' using errcode='42501'; end if;
  if public.is_admin() is true then
    select lower(trim(branding->'roleDirectory'->>viewer::text)) into tier
      from public.site_settings where id='main';
    -- Existing legacy admins without an override resolve to chief.
    if tier is not null and tier not in ('chief','sovereign','co_chief','co-chief') then
      raise exception 'forbidden' using errcode='42501';
    end if;
  elsif owner_id is distinct from viewer then
    raise exception 'forbidden' using errcode='42501';
  end if;

  with eps as materialized (
    select id,episode_number,title,title_hi from public.episodes
    where story_id=p_story_id and is_deleted=false
  ), progress as materialized (
    select h.episode_id,h.user_id,h.completed,
      case when h.duration_sec>0 then
        least(100::numeric,greatest(0::numeric,100::numeric*h.position_sec/h.duration_sec))
      end as pct
    from public.listening_history h join eps e on e.id=h.episode_id
    where h.story_id=p_story_id
  ), counts as (
    select episode_id,count(*) as n,count(*) filter(where completed) as done,
      round(avg(pct)) as average from progress group by episode_id
  ), page_rows as (
    select e.*,coalesce(c.n,0) as n,coalesce(c.done,0) as done,c.average
    from eps e left join counts c on c.episode_id=e.id
    order by e.episode_number,e.id limit 50 offset p_page*50
  )
  select jsonb_build_object(
    'storyId',p_story_id,'ownerUid',owner_id,'page',p_page,
    'totalEpisodes',(select count(*) from eps),
    'uniqueListeners',count(distinct user_id),
    'totalTrackedPlays',count(*),
    'totalCompletions',count(*) filter(where completed),
    'incomplete',count(*) filter(where completed is not true),
    'completionRatePct',coalesce(round(100.0*(count(*) filter(where completed))/nullif(count(*),0)),0),
    'avgProgressPct',round(avg(pct)),
    'maxPlays',coalesce((select max(n) from counts),0),
    'episodes',coalesce((select jsonb_agg(jsonb_build_object(
      'episodeId',id,'episodeNumber',episode_number,'title',title,'titleHi',coalesce(nullif(title_hi,''),title),
      'plays',n,'completions',done,'incomplete',n-done,'avgProgressPct',average,
      'completionRatePct',coalesce(round(100.0*done/nullif(n,0)),0)
    ) order by episode_number,id) from page_rows),'[]'::jsonb)
  ) into result from progress;
  return result;
end;
$$;
revoke all on function public.get_creator_story_analytics_v5(text,integer) from public, anon;
grant execute on function public.get_creator_story_analytics_v5(text,integer) to authenticated;

-- Directory reads use the caller's RLS visibility. No listener or contact data.
create or replace function public.get_studio_directory_v5(p_page integer default 0)
returns jsonb language plpgsql stable security invoker set search_path = pg_catalog
as $$
declare tier text; result jsonb;
begin
  if auth.uid() is null or public.is_admin() is not true then
    raise exception 'forbidden' using errcode='42501';
  end if;
  select lower(trim(branding->'roleDirectory'->>auth.uid()::text)) into tier
    from public.site_settings where id='main';
  if tier is not null and tier not in ('chief','sovereign','co_chief','co-chief') then
    raise exception 'forbidden' using errcode='42501';
  end if;
  if p_page is null or p_page not between 0 and 1000000 then
    raise exception 'invalid page' using errcode='22023';
  end if;
  with people as materialized (
    select id,owner_uid,name,handle,language,followers_count,verified,folder_slug from public.creators
    union all
    select distinct on (s.creator_id) s.creator_id,s.creator_owner_uid,s.creator_name,
      '@studio',s.language,0,false,null
    from public.stories s where s.is_deleted=false and s.creator_id<>''
      and not exists(select 1 from public.creators c where c.id=s.creator_id)
  ), page as (
    select * from people order by name,id limit 50 offset p_page*50
  ), counts as (
    select p.id,count(distinct s.id) stories_count,count(e.id) episodes_count
    from page p left join public.stories s on s.is_deleted=false and
      (s.creator_owner_uid=p.owner_uid or (p.owner_uid is null and s.creator_id=p.id))
    left join public.episodes e on e.story_id=s.id and e.is_deleted=false group by p.id
  )
  select jsonb_build_object('total',(select count(*) from people),
    'items',coalesce(jsonb_agg(to_jsonb(p)||to_jsonb(c) order by p.name,p.id),'[]'::jsonb))
    into result from page p join counts c using(id);
  return result;
end;
$$;
revoke all on function public.get_studio_directory_v5(integer) from public,anon;
grant execute on function public.get_studio_directory_v5(integer) to authenticated;
commit;
