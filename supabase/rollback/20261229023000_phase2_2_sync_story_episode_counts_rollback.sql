-- Rollback for Phase 2.2: 20261229023000_phase2_2_sync_story_episode_counts.sql
--
-- Removes ONLY the Phase 2.2 episode count sync trigger and helper functions.
-- Preserves all stories, episodes, and reconciled data.

drop trigger if exists trg_sync_story_episode_count on public.episodes;
drop function if exists public.trg_sync_story_episode_count();
drop function if exists public.sync_story_episode_count(text);
