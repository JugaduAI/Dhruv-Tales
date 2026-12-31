-- Revert the application first. Keep all financial and entitlement history.
begin;
drop function if exists public.claim_daily_episode(text,text);
drop function if exists public.unlock_episode_checked(uuid,text,integer);
drop policy if exists daily_unlocks_read_phase10 on public.daily_unlocks;
drop policy if exists daily_unlocks_own_all on public.daily_unlocks;
create policy daily_unlocks_own_all on public.daily_unlocks for all
 using ((user_id=auth.uid() and public.is_not_banned()) or public.is_admin())
 with check (user_id=auth.uid() and public.is_not_banned());
notify pgrst,'reload schema';
commit;
