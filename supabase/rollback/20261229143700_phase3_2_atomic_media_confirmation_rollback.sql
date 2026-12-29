-- =============================================================================
-- Rollback for Phase 3.2: 20261229143700_phase3_2_atomic_media_confirmation.sql
--
-- Removes ONLY the Phase 3.2 atomic confirmation RPC function and helper index.
-- Preserves ALL storage_objects rows, stories, episodes, media references,
-- episode counts, wallet balances, audit logs, and existing Backblaze B2 files.
--
-- Run manually in the Supabase SQL Editor ONLY if rolling back Phase 3.2.
-- Note: Roll back the backend code deployment FIRST so confirm-upload does not
-- call a dropped RPC.
-- =============================================================================

drop function if exists public.confirm_storage_object_upload(
  text, text, text, uuid, text, text, text, bigint, text, text, integer, text, timestamptz, boolean
);

drop index if exists public.idx_storage_objects_status_path_prefix;
