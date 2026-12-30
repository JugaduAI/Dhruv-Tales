-- =============================================================================
-- Dhruv Tales — Phase 4 Rollback: Remove Phase 4 Indexes & Aggregate RPCs
-- File: supabase/rollback/20261230080000_phase4_database_api_optimization_rollback.sql
--
-- SAFETY:
--   - Removes ONLY the 4 indexes and 2 read-only RPCs introduced by Phase 4.
--   - Does NOT delete, modify, or touch any table data, columns, triggers,
--     RLS policies, or Phase 1–3.7 migrations.
--   - Safe to re-run (IF EXISTS).
--   - Client automatically falls back to direct head-only counts when
--     get_admin_dashboard_counts is absent.
-- =============================================================================

drop function if exists public.get_creator_studio_summary(uuid);
drop function if exists public.get_admin_dashboard_counts();

drop index if exists public.idx_daily_unlocks_user_created;
drop index if exists public.idx_listening_history_owner_updated;
drop index if exists public.idx_episodes_owner_active_num;
drop index if exists public.idx_stories_owner_active_updated;
