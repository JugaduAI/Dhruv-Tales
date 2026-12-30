-- =============================================================================
-- Dhruv Tales — Phase 4: Database Performance Indexes & Aggregate RPCs
-- File: supabase/migrations/20261230080000_phase4_database_api_optimization.sql
--
-- SAFETY:
--   - Strictly additive & idempotent (IF NOT EXISTS / CREATE OR REPLACE).
--   - Does NOT drop, alter, delete, or rewrite any existing rows or columns.
--   - Does NOT touch or replace any Phase 1–3.7 tables, indexes, triggers, or RPCs.
--   - Do NOT execute automatically against production; review and run manually
--     in the Supabase SQL Editor.
--   - Matching rollback:
--     supabase/rollback/20261230080000_phase4_database_api_optimization_rollback.sql
--
-- EXECUTION ORDER:
--   1. Run after schema.sql and all migrations through
--      20261230060000_phase3_7_media_duration_recovery.sql.
--   2. Run in Supabase SQL Editor as postgres/owner role.
--   3. Verify indexes & RPCs exist via pg_indexes / pg_proc.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Targeted Composite & Partial Indexes (matching confirmed hot queries)
--    None of these duplicate Phase 1, Phase 2, Phase 2.1, or Phase 3 indexes.
-- -----------------------------------------------------------------------------

-- Creator Studio: fetchCreatorOwnStories & fetchStudioWorkspaceData
-- WHERE creator_owner_uid = $1 AND is_deleted = false ORDER BY updated_at DESC
create index if not exists idx_stories_owner_active_updated
  on public.stories (creator_owner_uid, updated_at desc)
  where is_deleted = false;

-- Creator Studio: fetchStudioWorkspaceData episode list
-- WHERE creator_owner_uid = $1 AND is_deleted = false ORDER BY episode_number ASC
create index if not exists idx_episodes_owner_active_num
  on public.episodes (creator_owner_uid, episode_number asc)
  where is_deleted = false;

-- Creator Studio: fetchStudioWorkspaceData & fetchCreatorAnalyticsHistory
-- WHERE story_owner_uid = $1 ORDER BY updated_at DESC
create index if not exists idx_listening_history_owner_updated
  on public.listening_history (story_owner_uid, updated_at desc);

-- Listener Activity: fetchUserActivity daily_unlocks
-- WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100
create index if not exists idx_daily_unlocks_user_created
  on public.daily_unlocks (user_id, created_at desc);

-- -----------------------------------------------------------------------------
-- 2. Single-Query Admin Dashboard Counts RPC
--    Replaces 8 parallel PostgREST head-only COUNT round-trips on every Admin
--    Dashboard load/refresh with 1 single atomic read-only RPC call.
--    Client retains automatic fallback to the 8 head-only queries when this
--    migration has not yet been applied.
-- -----------------------------------------------------------------------------

create or replace function public.get_admin_dashboard_counts()
returns jsonb
language plpgsql
security definer
stable
set search_path = public, pg_temp
as $$
declare
  v_users bigint := 0;
  v_banned_users bigint := 0;
  v_pending_requests bigint := 0;
  v_stories bigint := 0;
  v_deleted_stories bigint := 0;
  v_episodes bigint := 0;
  v_creators bigint := 0;
  v_audit_logs bigint := 0;
begin
  if not (coalesce(auth.role(), '') = 'service_role' or public.is_admin()) then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  select
    count(*)::bigint,
    count(*) filter (where coalesce(banned, false) = true)::bigint
  into v_users, v_banned_users
  from public.profiles;

  select count(*)::bigint
  into v_pending_requests
  from public.creator_requests
  where status = 'pending';

  select
    count(*) filter (where coalesce(is_deleted, false) = false)::bigint,
    count(*) filter (where coalesce(is_deleted, false) = true)::bigint
  into v_stories, v_deleted_stories
  from public.stories;

  select count(*)::bigint
  into v_episodes
  from public.episodes
  where coalesce(is_deleted, false) = false;

  select count(*)::bigint
  into v_creators
  from public.creators;

  select count(*)::bigint
  into v_audit_logs
  from public.audit_logs;

  return jsonb_build_object(
    'users', v_users,
    'bannedUsers', v_banned_users,
    'pendingRequests', v_pending_requests,
    'stories', v_stories,
    'deletedStories', v_deleted_stories,
    'episodes', v_episodes,
    'creators', v_creators,
    'auditLogs', v_audit_logs
  );
end;
$$;

revoke all on function public.get_admin_dashboard_counts() from public;
grant execute on function public.get_admin_dashboard_counts() to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 3. Read-Only Creator Studio Aggregate Summary RPC
--    Provides exact creator KPI counts without downloading up to 2,000 episode
--    rows or 500 listening history rows just for summary cards.
--    Privacy: NEVER exposes storage quotas, bucket usage, or other creators' data.
-- -----------------------------------------------------------------------------

create or replace function public.get_creator_studio_summary(
  p_owner_uid uuid default null
)
returns jsonb
language plpgsql
security definer
stable
set search_path = public, pg_temp
as $$
declare
  v_is_service boolean := coalesce(auth.role(), '') = 'service_role';
  v_is_admin boolean := false;
  v_caller_uid uuid := auth.uid();
  v_target_uid uuid;
  v_total_stories bigint := 0;
  v_published_stories bigint := 0;
  v_draft_stories bigint := 0;
  v_archived_stories bigint := 0;
  v_total_plays bigint := 0;
  v_total_episodes bigint := 0;
  v_unique_listeners bigint := 0;
  v_completed_listens bigint := 0;
begin
  if not v_is_service then
    if v_caller_uid is null then
      raise exception 'authentication_required' using errcode = '42501';
    end if;
    if not public.is_not_banned() then
      raise exception 'forbidden' using errcode = '42501';
    end if;
    v_is_admin := public.is_admin();
    if not v_is_admin and not public.is_creator() then
      raise exception 'forbidden' using errcode = '42501';
    end if;
  end if;

  if p_owner_uid is not null then
    if not (v_is_service or v_is_admin or p_owner_uid = v_caller_uid) then
      raise exception 'forbidden' using errcode = '42501';
    end if;
    v_target_uid := p_owner_uid;
  else
    -- Admin / service_role with null p_owner_uid receives platform-wide totals;
    -- Creators receive strictly their own studio totals.
    if v_is_service or v_is_admin then
      v_target_uid := null;
    else
      v_target_uid := v_caller_uid;
    end if;
  end if;

  select
    count(*)::bigint,
    count(*) filter (where visibility = 'published')::bigint,
    count(*) filter (where visibility = 'draft')::bigint,
    count(*) filter (where visibility = 'archived')::bigint,
    coalesce(sum(greatest(coalesce(total_plays, 0), 0)), 0)::bigint
  into
    v_total_stories,
    v_published_stories,
    v_draft_stories,
    v_archived_stories,
    v_total_plays
  from public.stories
  where coalesce(is_deleted, false) = false
    and (v_target_uid is null or creator_owner_uid = v_target_uid);

  select count(*)::bigint
  into v_total_episodes
  from public.episodes
  where coalesce(is_deleted, false) = false
    and (v_target_uid is null or creator_owner_uid = v_target_uid);

  select
    count(distinct user_id)::bigint,
    count(*) filter (where coalesce(completed, false) = true)::bigint
  into v_unique_listeners, v_completed_listens
  from public.listening_history
  where (v_target_uid is null or story_owner_uid = v_target_uid);

  return jsonb_build_object(
    'scopeOwnerUid', v_target_uid,
    'totalStories', v_total_stories,
    'publishedStories', v_published_stories,
    'draftStories', v_draft_stories,
    'archivedStories', v_archived_stories,
    'totalEpisodes', v_total_episodes,
    'totalPlays', v_total_plays,
    'uniqueListeners', v_unique_listeners,
    'completedListens', v_completed_listens
  );
end;
$$;

revoke all on function public.get_creator_studio_summary(uuid) from public;
grant execute on function public.get_creator_studio_summary(uuid) to authenticated, service_role;
