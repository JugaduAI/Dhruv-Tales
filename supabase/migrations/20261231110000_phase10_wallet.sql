-- Apply once before deploying the matching clients. Keep the existing spend RPC intact.
begin;
do $$ begin
  if to_regprocedure('public.unlock_episode(uuid,text)') is null then
    raise exception 'Missing baseline unlock_episode';
  end if;
end $$;

-- Both claim paths take the same per-buyer lock. Shared row locks hold the
-- catalog price and publication state stable until the old spend RPC commits.
create or replace function public.unlock_episode_checked(p_user uuid,p_episode text,p_max_price integer)
returns jsonb language plpgsql security definer set search_path=pg_catalog,public as $$
declare
  price integer;
  ep text := btrim(p_episode);
begin
  if p_user is null or ep is null or ep='' or p_max_price is null or p_max_price<0 then
    return jsonb_build_object('status','invalid_request');
  end if;
  perform pg_advisory_xact_lock(hashtextextended('dt.claim.'||p_user::text,0));
  perform 1 from public.profiles where id=p_user and not banned and not is_disabled for share;
  if not found then return jsonb_build_object('status','invalid_request'); end if;
  select coalesce(s.price_override_coins,e.price_stars) into price
    from public.episodes e join public.stories s on s.id=e.story_id
    where e.id=ep and not e.is_deleted and not s.is_deleted and s.visibility='published'
    for share of s,e;
  if not found or price is null or price<0 then
    return jsonb_build_object('status','episode_not_found');
  end if;
  if exists(select 1 from public.daily_unlocks where user_id=p_user and episode_id=ep) then
    return jsonb_build_object('status','daily_access');
  end if;
  if price>p_max_price and not exists(select 1 from public.unlocks where user_id=p_user and episode_id=ep) then
    return jsonb_build_object('status','price_changed','effectivePrice',price);
  end if;
  return public.unlock_episode(p_user,ep);
end $$;
revoke all on function public.unlock_episode_checked(uuid,text,integer) from public,anon,authenticated;
grant execute on function public.unlock_episode_checked(uuid,text,integer) to service_role;

-- The browser can read its claims but cannot insert, change or reset the counter.
drop policy if exists daily_unlocks_own_all on public.daily_unlocks;
drop policy if exists daily_unlocks_read_phase10 on public.daily_unlocks;
create policy daily_unlocks_read_phase10 on public.daily_unlocks for select
  using ((user_id=auth.uid() and public.is_not_banned()) or public.is_admin());

create or replace function public.claim_daily_episode(p_story text,p_episode text)
returns jsonb language plpgsql security definer set search_path=pg_catalog,public as $$
declare
  buyer uuid := auth.uid();
  claim public.daily_unlocks%rowtype;
  day_key text;
  allowance integer;
  price integer;
begin
  if buyer is null or p_story is null or p_episode is null then return null; end if;
  perform pg_advisory_xact_lock(hashtextextended('dt.claim.'||buyer::text,0));
  perform 1 from public.profiles where id=buyer and not banned and not is_disabled for share;
  if not found then return null; end if;
  select coalesce(s.price_override_coins,e.price_stars) into price
    from public.episodes e join public.stories s on s.id=e.story_id
    where e.id=p_episode and s.id=p_story and not e.is_deleted and not s.is_deleted
      and s.visibility='published' for share of s,e;
  if not found or price is null or price<=0 then return null; end if;
  select * into claim from public.daily_unlocks where user_id=buyer and episode_id=p_episode;
  if found then return to_jsonb(claim); end if;
  if exists(select 1 from public.unlocks where user_id=buyer and episode_id=p_episode) then return null; end if;
  select daily_free_limit into allowance from public.economy_settings
    where id='economy' and daily_free_enabled for share;
  if not found or allowance is null then return null; end if;
  day_key := to_char(clock_timestamp() at time zone 'UTC','YYYY-MM-DD');
  if (select count(*) from public.daily_unlocks where user_id=buyer and unlock_date=day_key)>=allowance then
    return null;
  end if;
  insert into public.daily_unlocks(id,user_id,story_id,episode_id,unlock_date)
    values (gen_random_uuid()::text,buyer,p_story,p_episode,day_key) returning * into claim;
  return to_jsonb(claim);
end $$;
revoke all on function public.claim_daily_episode(text,text) from public,anon;
grant execute on function public.claim_daily_episode(text,text) to authenticated;
notify pgrst,'reload schema';
commit;
