-- =============================================================================
-- Dhruv Tales — Phase 2 Rollback Script (moved outside supabase/migrations/)
-- File: supabase/rollback/20261229_phase2_indexes_and_analytics_rpcs_rollback.sql
--
-- SAFETY:
--   - Cleanly removes ONLY the Phase 2 indexes and RPC introduced in
--     supabase/migrations/20261229_phase2_indexes_and_analytics_rpcs.sql.
--   - Does NOT affect any table schema, rows, RLS policies, or Phase 1 objects.
--   - Run manually in Supabase SQL Editor only if rolling back Phase 2 DB objects.
-- =============================================================================

drop function if exists public.get_admin_analytics_summary(timestamptz, timestamptz, text);

drop index if exists public.idx_story_ratings_story_stars;
drop index if exists public.idx_unlocks_story_unlocked;
drop index if exists public.idx_audit_logs_action_created;
drop index if exists public.idx_sessions_updated_desc;
drop index if exists public.idx_creator_requests_created_desc;
drop index if exists public.idx_bookmarks_user_type_created;
drop index if exists public.idx_listening_history_user_updated;
drop index if exists public.idx_listening_history_story_updated;
drop index if exists public.idx_listening_history_updated_desc;
drop index if exists public.idx_transactions_user_type_created;
drop index if exists public.idx_transactions_type_created;
drop index if exists public.idx_episodes_story_deleted_num;
drop index if exists public.idx_episodes_story_active_num;
drop index if exists public.idx_stories_deleted_updated;
drop index if exists public.idx_stories_active_featured;
drop index if exists public.idx_stories_active_trending;
drop index if exists public.idx_stories_active_rating_plays;
drop index if exists public.idx_stories_active_vis_lang_plays;
drop index if exists public.idx_stories_active_vis_genre_plays;
drop index if exists public.idx_stories_active_vis_updated;
drop index if exists public.idx_profiles_last_seen_desc;
drop index if exists public.idx_profiles_created_at_desc;
