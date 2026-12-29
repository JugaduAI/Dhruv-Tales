-- =============================================================================
-- Dhruv Tales — Phase 2.1 Rollback Script
-- File: supabase/rollback/20261229_phase2_1_drop_redundant_listening_history_index_rollback.sql
--
-- SAFETY:
--   - Recreates public.idx_listening_history_user_updated only if rolling back
--     supabase/migrations/20261229_phase2_1_drop_redundant_listening_history_index.sql.
--   - Does NOT touch public.idx_listening_history_user or any table data.
--   - Run manually in Supabase SQL Editor only if rollback is desired.
-- =============================================================================

create index if not exists idx_listening_history_user_updated
  on public.listening_history (user_id, updated_at desc);
