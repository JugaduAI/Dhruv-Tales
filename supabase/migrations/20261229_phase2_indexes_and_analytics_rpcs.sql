-- =============================================================================
-- Dhruv Tales — Phase 2: Database Performance Indexes & Analytics Aggregation RPCs
-- File: supabase/migrations/20261229_phase2_indexes_and_analytics_rpcs.sql
--
-- SAFETY:
--   - Strictly additive & idempotent (IF NOT EXISTS / CREATE OR REPLACE).
--   - Does NOT drop, alter, delete, or rewrite any existing rows or columns.
--   - Do NOT execute automatically against production; review and run manually
--     in the Supabase SQL Editor.
--   - Rollback file: 20261229_phase2_indexes_and_analytics_rpcs_rollback.sql
--
-- EXECUTION ORDER:
--   1. Run after schema.sql and existing 20261225–20261227 migrations.
--   2. Run in Supabase SQL Editor as postgres/owner role.
--   3. Verify indexes & RPCs exist via pg_indexes / pg_proc.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Composite & Partial Indexes (justified by Phase 2 queries)
-- -----------------------------------------------------------------------------

-- Admin Users paginated list (ORDER BY created_at DESC) & presence checks
create index if not exists idx_profiles_created_at_desc
  on public.profiles (created_at desc);

create index if not exists idx_profiles_last_seen_desc
  on public.profiles (last_seen desc nulls last);

-- Catalog & Homepage paginated queries (exclude soft-deleted stories)
create index if not exists idx_stories_active_vis_updated
  on public.stories (visibility, updated_at desc)
  where is_deleted = false;

create index if not exists idx_stories_active_vis_genre_plays
  on public.stories (visibility, genre_id, total_plays desc)
  where is_deleted = false;

create index if not exists idx_stories_active_vis_lang_plays
  on public.stories (visibility, language, total_plays desc)
  where is_deleted = false;

create index if not exists idx_stories_active_rating_plays
  on public.stories (visibility, rating desc, total_plays desc)
  where is_deleted = false;

create index if not exists idx_stories_active_trending
  on public.stories (total_plays desc)
  where is_deleted = false and is_trending = true;

create index if not exists idx_stories_active_featured
  on public.stories (total_plays desc)
  where is_deleted = false and is_featured = true;

-- Admin Trash view for soft-deleted stories
create index if not exists idx_stories_deleted_updated
  on public.stories (updated_at desc)
  where is_deleted = true;

-- Episode pagination & distant single-episode resume (e.g., Episode 85 without 1..84)
create index if not exists idx_episodes_story_active_num
  on public.episodes (story_id, episode_number asc)
  where is_deleted = false;

create index if not exists idx_episodes_story_deleted_num
  on public.episodes (story_id, episode_number asc)
  where is_deleted = true;

-- Analytics & filtered transaction pagination
create index if not exists idx_transactions_type_created
  on public.transactions (type, created_at desc);

create index if not exists idx_transactions_user_type_created
  on public.transactions (user_id, type, created_at desc);

-- Analytics date-range listening scans & user history pagination
create index if not exists idx_listening_history_updated_desc
  on public.listening_history (updated_at desc);

create index if not exists idx_listening_history_story_updated
  on public.listening_history (story_id, updated_at desc);

create index if not exists idx_listening_history_user_updated
  on public.listening_history (user_id, updated_at desc);

-- Library bookmarks filtered by target_type + deterministic pagination
create index if not exists idx_bookmarks_user_type_created
  on public.bookmarks (user_id, target_type, created_at desc);

-- Admin Creator Requests paginated queue
create index if not exists idx_creator_requests_created_desc
  on public.creator_requests (created_at desc);

-- Active session presence lookups
create index if not exists idx_sessions_updated_desc
  on public.sessions (updated_at desc);

-- Admin Audit Logs filtered by action
create index if not exists idx_audit_logs_action_created
  on public.audit_logs (action, created_at desc);

-- Unlocks analytics per story
create index if not exists idx_unlocks_story_unlocked
  on public.unlocks (story_id, unlocked_at desc);

-- Fast rating average aggregation
create index if not exists idx_story_ratings_story_stars
  on public.story_ratings (story_id, stars);

-- -----------------------------------------------------------------------------
-- 2. Platform-Wide Admin Analytics Aggregation RPC (eliminates 10k-row JS scan)
-- -----------------------------------------------------------------------------

create or replace function public.get_admin_analytics_summary(
  p_start_at timestamptz default null,
  p_end_at timestamptz default null,
  p_granularity text default 'daily'
)
returns jsonb
language plpgsql
security definer
stable
set search_path = public, pg_temp
as $$
declare
  v_trunc text;
  v_total_purchased bigint := 0;
  v_total_spent bigint := 0;
  v_total_bonus bigint := 0;
  v_total_refund bigint := 0;
  v_total_admin_adjust bigint := 0;
  v_total_inr_revenue numeric := 0;
  v_total_unlocks bigint := 0;
  v_active_spenders bigint := 0;
  v_tx_matched bigint := 0;
  v_hist_matched bigint := 0;
  v_total_tracked_plays bigint := 0;
  v_balance_outstanding bigint := 0;
  v_total_users bigint := 0;
  v_banned_users bigint := 0;
  v_overall_conv numeric := 0;
  v_time_series jsonb := '[]'::jsonb;
  v_spend_by_story jsonb := '[]'::jsonb;
  v_spend_by_episode jsonb := '[]'::jsonb;
  v_spend_by_genre jsonb := '[]'::jsonb;
  v_spend_by_creator jsonb := '[]'::jsonb;
  v_spend_by_language jsonb := '[]'::jsonb;
  v_top_spenders jsonb := '[]'::jsonb;
  v_conversion_by_story jsonb := '[]'::jsonb;
begin
  -- Authorization: only service_role (Edge Worker / Node API) or authenticated admin
  if not (coalesce(auth.role(), '') = 'service_role' or public.is_admin()) then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  v_trunc := case lower(coalesce(p_granularity, 'daily'))
    when 'monthly' then 'month'
    when 'weekly' then 'week'
    else 'day'
  end;

  -- User totals & wallet balance outstanding
  select
    count(*)::bigint,
    count(*) filter (where coalesce(banned, false) = true)::bigint
  into v_total_users, v_banned_users
  from public.profiles;

  select coalesce(sum(stars), 0)::bigint
  into v_balance_outstanding
  from public.wallets;

  -- Transaction KPIs (strictly separating purchased, bonus, spent, refund, admin_adjust, INR)
  select
    count(*)::bigint,
    coalesce(sum(stars) filter (where type = 'purchase' and stars > 0), 0)::bigint,
    coalesce(sum(abs(stars)) filter (where type = 'spend' and stars <> 0), 0)::bigint,
    coalesce(sum(stars) filter (where type = 'bonus' and stars > 0), 0)::bigint,
    coalesce(sum(stars) filter (where type = 'refund' and stars > 0), 0)::bigint,
    coalesce(sum(stars) filter (where type = 'admin_adjust'), 0)::bigint,
    coalesce(sum(amount_inr) filter (where type = 'purchase' and stars > 0 and amount_inr is not null), 0)::numeric,
    count(*) filter (where type = 'spend' and stars <> 0)::bigint,
    count(distinct user_id) filter (where type = 'spend' and stars <> 0)::bigint
  into
    v_tx_matched,
    v_total_purchased,
    v_total_spent,
    v_total_bonus,
    v_total_refund,
    v_total_admin_adjust,
    v_total_inr_revenue,
    v_total_unlocks,
    v_active_spenders
  from public.transactions
  where (p_start_at is null or created_at >= p_start_at)
    and (p_end_at is null or created_at <= p_end_at);

  -- Listening history counts
  select
    count(*)::bigint
  into v_hist_matched
  from public.listening_history
  where (p_start_at is null or updated_at >= p_start_at)
    and (p_end_at is null or updated_at <= p_end_at);

  v_total_tracked_plays := v_hist_matched;

  if v_total_tracked_plays > 0 and v_total_unlocks > 0 then
    v_overall_conv := round((v_total_unlocks::numeric / v_total_tracked_plays::numeric) * 100, 1);
  end if;

  -- Time-series buckets (UTC) combining transactions + listening history
  with tx_buckets as (
    select
      date_trunc(v_trunc, created_at at time zone 'UTC') as bucket_dt,
      coalesce(sum(stars) filter (where type = 'purchase' and stars > 0), 0)::bigint as purchased_coins,
      coalesce(sum(abs(stars)) filter (where type = 'spend' and stars <> 0), 0)::bigint as spent_coins,
      coalesce(sum(stars) filter (where type = 'bonus' and stars > 0), 0)::bigint as bonus_coins,
      coalesce(sum(stars) filter (where type = 'refund' and stars > 0), 0)::bigint as refund_coins,
      coalesce(sum(stars) filter (where type = 'admin_adjust'), 0)::bigint as admin_adjust_coins,
      count(*) filter (where type = 'spend' and stars <> 0)::bigint as unlock_count
    from public.transactions
    where (p_start_at is null or created_at >= p_start_at)
      and (p_end_at is null or created_at <= p_end_at)
    group by 1
  ),
  play_buckets as (
    select
      date_trunc(v_trunc, updated_at at time zone 'UTC') as bucket_dt,
      count(*)::bigint as play_count
    from public.listening_history
    where (p_start_at is null or updated_at >= p_start_at)
      and (p_end_at is null or updated_at <= p_end_at)
    group by 1
  ),
  merged as (
    select
      coalesce(t.bucket_dt, p.bucket_dt) as bucket_dt,
      coalesce(t.purchased_coins, 0) as purchased_coins,
      coalesce(t.spent_coins, 0) as spent_coins,
      coalesce(t.bonus_coins, 0) as bonus_coins,
      coalesce(t.refund_coins, 0) as refund_coins,
      coalesce(t.admin_adjust_coins, 0) as admin_adjust_coins,
      coalesce(t.unlock_count, 0) as unlock_count,
      coalesce(p.play_count, 0) as play_count
    from tx_buckets t
    full outer join play_buckets p on p.bucket_dt = t.bucket_dt
    order by 1 asc
  )
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'bucketKey', case v_trunc
          when 'month' then to_char(bucket_dt, 'YYYY-MM')
          else to_char(bucket_dt, 'YYYY-MM-DD')
        end,
        'label', case v_trunc
          when 'month' then to_char(bucket_dt, 'Mon YYYY')
          when 'week' then 'Wk ' || to_char(bucket_dt, 'MM/DD')
          else to_char(bucket_dt, 'MM/DD')
        end,
        'purchasedCoins', purchased_coins,
        'spentCoins', spent_coins,
        'bonusCoins', bonus_coins,
        'refundCoins', refund_coins,
        'adminAdjustCoins', admin_adjust_coins,
        'unlockCount', unlock_count,
        'playCount', play_count
      ) order by bucket_dt asc
    ),
    '[]'::jsonb
  )
  into v_time_series
  from merged;

  -- Spend by Story
  with spend_tx as (
    select
      t.user_id,
      coalesce(t.story_id, e.story_id, 'unknown-story') as story_id,
      t.episode_id,
      abs(t.stars)::bigint as coins
    from public.transactions t
    left join public.episodes e on e.id = t.episode_id
    where t.type = 'spend' and t.stars <> 0
      and (p_start_at is null or t.created_at >= p_start_at)
      and (p_end_at is null or t.created_at <= p_end_at)
  )
  select coalesce(
    jsonb_agg(row_json order by coins_spent desc, unlock_count desc),
    '[]'::jsonb
  )
  into v_spend_by_story
  from (
    select
      x.story_id,
      sum(x.coins)::bigint as coins_spent,
      count(*)::bigint as unlock_count,
      jsonb_build_object(
        'id', x.story_id,
        'label', coalesce(s.title, x.story_id),
        'secondaryLabel', c.name,
        'coinsSpent', sum(x.coins)::bigint,
        'unlockCount', count(*)::bigint,
        'uniqueSpenders', count(distinct x.user_id)::bigint,
        'sharePct', case when v_total_spent > 0 then round((sum(x.coins)::numeric / v_total_spent::numeric) * 100, 1) else 0 end
      ) as row_json
    from spend_tx x
    left join public.stories s on s.id = x.story_id
    left join public.creators c on c.id = s.creator_id
    group by x.story_id, s.title, c.name
    order by coins_spent desc, unlock_count desc
    limit 25
  ) sub;

  -- Spend by Episode
  with spend_tx as (
    select
      t.user_id,
      t.episode_id,
      coalesce(t.story_id, e.story_id, 'unknown-story') as story_id,
      abs(t.stars)::bigint as coins
    from public.transactions t
    left join public.episodes e on e.id = t.episode_id
    where t.type = 'spend' and t.stars <> 0 and t.episode_id is not null
      and (p_start_at is null or t.created_at >= p_start_at)
      and (p_end_at is null or t.created_at <= p_end_at)
  )
  select coalesce(
    jsonb_agg(row_json order by coins_spent desc, unlock_count desc),
    '[]'::jsonb
  )
  into v_spend_by_episode
  from (
    select
      sum(x.coins)::bigint as coins_spent,
      count(*)::bigint as unlock_count,
      jsonb_build_object(
        'id', x.episode_id,
        'label', coalesce(e.title, x.episode_id),
        'secondaryLabel', coalesce(s.title, x.story_id),
        'storyId', x.story_id,
        'storyTitle', coalesce(s.title, x.story_id),
        'episodeNumber', coalesce(e.episode_number, 0),
        'coinsSpent', sum(x.coins)::bigint,
        'unlockCount', count(*)::bigint,
        'uniqueSpenders', count(distinct x.user_id)::bigint,
        'sharePct', case when v_total_spent > 0 then round((sum(x.coins)::numeric / v_total_spent::numeric) * 100, 1) else 0 end
      ) as row_json
    from spend_tx x
    left join public.episodes e on e.id = x.episode_id
    left join public.stories s on s.id = x.story_id
    group by x.episode_id, e.title, e.episode_number, x.story_id, s.title
    order by coins_spent desc, unlock_count desc
    limit 25
  ) sub;

  -- Spend by Genre
  with spend_tx as (
    select
      t.user_id,
      coalesce(s.genre_id, 'unknown') as genre_id,
      abs(t.stars)::bigint as coins
    from public.transactions t
    left join public.episodes e on e.id = t.episode_id
    left join public.stories s on s.id = coalesce(t.story_id, e.story_id)
    where t.type = 'spend' and t.stars <> 0
      and (p_start_at is null or t.created_at >= p_start_at)
      and (p_end_at is null or t.created_at <= p_end_at)
  )
  select coalesce(
    jsonb_agg(row_json order by coins_spent desc, unlock_count desc),
    '[]'::jsonb
  )
  into v_spend_by_genre
  from (
    select
      sum(x.coins)::bigint as coins_spent,
      count(*)::bigint as unlock_count,
      jsonb_build_object(
        'id', x.genre_id,
        'label', coalesce(cat.name_en, x.genre_id),
        'coinsSpent', sum(x.coins)::bigint,
        'unlockCount', count(*)::bigint,
        'uniqueSpenders', count(distinct x.user_id)::bigint,
        'sharePct', case when v_total_spent > 0 then round((sum(x.coins)::numeric / v_total_spent::numeric) * 100, 1) else 0 end
      ) as row_json
    from spend_tx x
    left join public.categories cat on cat.id = x.genre_id
    group by x.genre_id, cat.name_en
    order by coins_spent desc, unlock_count desc
  ) sub;

  -- Spend by Creator
  with spend_tx as (
    select
      t.user_id,
      coalesce(s.creator_id, 'unknown') as creator_id,
      abs(t.stars)::bigint as coins
    from public.transactions t
    left join public.episodes e on e.id = t.episode_id
    left join public.stories s on s.id = coalesce(t.story_id, e.story_id)
    where t.type = 'spend' and t.stars <> 0
      and (p_start_at is null or t.created_at >= p_start_at)
      and (p_end_at is null or t.created_at <= p_end_at)
  )
  select coalesce(
    jsonb_agg(row_json order by coins_spent desc, unlock_count desc),
    '[]'::jsonb
  )
  into v_spend_by_creator
  from (
    select
      sum(x.coins)::bigint as coins_spent,
      count(*)::bigint as unlock_count,
      jsonb_build_object(
        'id', x.creator_id,
        'label', coalesce(c.name, x.creator_id),
        'coinsSpent', sum(x.coins)::bigint,
        'unlockCount', count(*)::bigint,
        'uniqueSpenders', count(distinct x.user_id)::bigint,
        'sharePct', case when v_total_spent > 0 then round((sum(x.coins)::numeric / v_total_spent::numeric) * 100, 1) else 0 end
      ) as row_json
    from spend_tx x
    left join public.creators c on c.id = x.creator_id
    group by x.creator_id, c.name
    order by coins_spent desc, unlock_count desc
    limit 25
  ) sub;

  -- Spend by Language
  with spend_tx as (
    select
      t.user_id,
      coalesce(s.language, 'unknown') as lang,
      abs(t.stars)::bigint as coins
    from public.transactions t
    left join public.episodes e on e.id = t.episode_id
    left join public.stories s on s.id = coalesce(t.story_id, e.story_id)
    where t.type = 'spend' and t.stars <> 0
      and (p_start_at is null or t.created_at >= p_start_at)
      and (p_end_at is null or t.created_at <= p_end_at)
  )
  select coalesce(
    jsonb_agg(row_json order by coins_spent desc, unlock_count desc),
    '[]'::jsonb
  )
  into v_spend_by_language
  from (
    select
      sum(x.coins)::bigint as coins_spent,
      count(*)::bigint as unlock_count,
      jsonb_build_object(
        'id', x.lang,
        'label', case x.lang
          when 'hi' then 'Hindi'
          when 'en' then 'English'
          when 'bilingual' then 'Bilingual (EN + HI)'
          else upper(x.lang)
        end,
        'coinsSpent', sum(x.coins)::bigint,
        'unlockCount', count(*)::bigint,
        'uniqueSpenders', count(distinct x.user_id)::bigint,
        'sharePct', case when v_total_spent > 0 then round((sum(x.coins)::numeric / v_total_spent::numeric) * 100, 1) else 0 end
      ) as row_json
    from spend_tx x
    group by x.lang
    order by coins_spent desc, unlock_count desc
  ) sub;

  -- Top Spenders
  select coalesce(
    jsonb_agg(row_json order by total_spent desc, total_purchased desc),
    '[]'::jsonb
  )
  into v_top_spenders
  from (
    select
      agg.user_id,
      agg.total_spent,
      agg.total_purchased,
      jsonb_build_object(
        'uid', agg.user_id,
        'displayName', coalesce(p.display_name, 'Listener'),
        'email', coalesce(p.email, ''),
        'totalSpent', agg.total_spent,
        'totalPurchased', agg.total_purchased,
        'currentBalance', coalesce(w.stars, 0),
        'unlockCount', agg.unlock_count,
        'banned', coalesce(p.banned, false),
        'warningCount', coalesce(p.warning_count, 0)
      ) as row_json
    from (
      select
        user_id,
        coalesce(sum(abs(stars)) filter (where type = 'spend' and stars <> 0), 0)::bigint as total_spent,
        coalesce(sum(stars) filter (where type = 'purchase' and stars > 0), 0)::bigint as total_purchased,
        count(*) filter (where type = 'spend' and stars <> 0)::bigint as unlock_count
      from public.transactions
      where (p_start_at is null or created_at >= p_start_at)
        and (p_end_at is null or created_at <= p_end_at)
      group by user_id
    ) agg
    left join public.profiles p on p.id = agg.user_id
    left join public.wallets w on w.user_id = agg.user_id
    where agg.total_spent > 0 or agg.total_purchased > 0
    order by agg.total_spent desc, agg.total_purchased desc
    limit 25
  ) sub;

  -- Conversion by Story (plays vs unlocks)
  with play_agg as (
    select
      story_id,
      count(*)::bigint as tracked_plays,
      count(distinct user_id)::bigint as unique_listeners
    from public.listening_history
    where (p_start_at is null or updated_at >= p_start_at)
      and (p_end_at is null or updated_at <= p_end_at)
    group by story_id
  ),
  spend_agg as (
    select
      coalesce(t.story_id, e.story_id) as story_id,
      count(*)::bigint as unlock_count,
      coalesce(sum(abs(t.stars)), 0)::bigint as coins_earned
    from public.transactions t
    left join public.episodes e on e.id = t.episode_id
    where t.type = 'spend' and t.stars <> 0
      and coalesce(t.story_id, e.story_id) is not null
      and (p_start_at is null or t.created_at >= p_start_at)
      and (p_end_at is null or t.created_at <= p_end_at)
    group by 1
  ),
  combined as (
    select
      coalesce(p.story_id, s.story_id) as story_id,
      coalesce(p.tracked_plays, 0) as tracked_plays,
      coalesce(p.unique_listeners, 0) as unique_listeners,
      coalesce(s.unlock_count, 0) as unlock_count,
      coalesce(s.coins_earned, 0) as coins_earned
    from play_agg p
    full outer join spend_agg s on s.story_id = p.story_id
  )
  select coalesce(
    jsonb_agg(row_json order by coins_earned desc, tracked_plays desc),
    '[]'::jsonb
  )
  into v_conversion_by_story
  from (
    select
      cb.coins_earned,
      cb.tracked_plays,
      jsonb_build_object(
        'storyId', cb.story_id,
        'storyTitle', coalesce(st.title, cb.story_id),
        'creatorName', coalesce(cr.name, 'Creator'),
        'trackedPlays', cb.tracked_plays,
        'uniqueListeners', cb.unique_listeners,
        'unlockCount', cb.unlock_count,
        'coinsEarned', cb.coins_earned,
        'conversionRatePct', case when cb.tracked_plays > 0 then round((cb.unlock_count::numeric / cb.tracked_plays::numeric) * 100, 1) else 0 end
      ) as row_json
    from combined cb
    left join public.stories st on st.id = cb.story_id
    left join public.creators cr on cr.id = st.creator_id
    order by cb.coins_earned desc, cb.tracked_plays desc
    limit 30
  ) sub;

  return jsonb_build_object(
    'counts', jsonb_build_object(
      'transactionsScanned', v_tx_matched,
      'historyScanned', v_hist_matched,
      'truncated', false
    ),
    'kpis', jsonb_build_object(
      'totalPurchasedCoins', v_total_purchased,
      'totalSpentCoins', v_total_spent,
      'totalBonusCoins', v_total_bonus,
      'totalRefundCoins', v_total_refund,
      'totalAdminAdjustCoins', v_total_admin_adjust,
      'totalInrRevenue', v_total_inr_revenue,
      'balanceOutstandingCoins', v_balance_outstanding,
      'totalUnlocks', v_total_unlocks,
      'totalTrackedPlays', v_total_tracked_plays,
      'overallConversionPct', v_overall_conv,
      'activeSpenders', v_active_spenders,
      'totalUsers', v_total_users,
      'bannedUsers', v_banned_users
    ),
    'timeSeries', v_time_series,
    'spendByStory', v_spend_by_story,
    'spendByEpisode', v_spend_by_episode,
    'spendByGenre', v_spend_by_genre,
    'spendByCreator', v_spend_by_creator,
    'spendByLanguage', v_spend_by_language,
    'topSpenders', v_top_spenders,
    'conversionByStory', v_conversion_by_story
  );
end;
$$;

revoke all on function public.get_admin_analytics_summary(timestamptz, timestamptz, text) from public, anon;
grant execute on function public.get_admin_analytics_summary(timestamptz, timestamptz, text) to authenticated, service_role;
