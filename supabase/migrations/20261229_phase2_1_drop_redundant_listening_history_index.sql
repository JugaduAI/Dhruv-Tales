-- =============================================================================
-- Dhruv Tales — Phase 2.1: Safe Removal of Redundant listening_history Index
-- File: supabase/migrations/20261229_phase2_1_drop_redundant_listening_history_index.sql
--
-- BACKGROUND:
--   schema.sql defines:
--     idx_listening_history_user ON public.listening_history (user_id, updated_at DESC)
--   Phase 2 migration added:
--     idx_listening_history_user_updated ON public.listening_history (user_id, updated_at DESC)
--
-- SAFETY:
--   - Does NOT execute automatically; review and run manually in Supabase SQL Editor.
--   - Verifies in pg_indexes that BOTH indexes exist on public.listening_history AND
--     have identical normalized definitions (everything after the index name matches,
--     including USING method, columns, sort order, and any WHERE clause).
--   - Drops ONLY the redundant Phase 2 index (idx_listening_history_user_updated).
--   - Keeps original schema.sql index (idx_listening_history_user) untouched.
--   - If either index is missing or their definitions differ, logs a NOTICE and
--     leaves both completely untouched.
--   - Separate rollback file:
--     supabase/rollback/20261229_phase2_1_drop_redundant_listening_history_index_rollback.sql
-- =============================================================================

do $$
declare
  v_orig_def text;
  v_dup_def text;
  v_orig_sig text;
  v_dup_sig text;
begin
  select indexdef into v_orig_def
  from pg_indexes
  where schemaname = 'public'
    and tablename = 'listening_history'
    and indexname = 'idx_listening_history_user';

  select indexdef into v_dup_def
  from pg_indexes
  where schemaname = 'public'
    and tablename = 'listening_history'
    and indexname = 'idx_listening_history_user_updated';

  if v_orig_def is null then
    raise notice 'SKIP: public.idx_listening_history_user does not exist; keeping idx_listening_history_user_updated.';
    return;
  end if;

  if v_dup_def is null then
    raise notice 'SKIP: public.idx_listening_history_user_updated is already absent.';
    return;
  end if;

  -- Strip the index name and normalize whitespace/casing to compare exact index semantics
  v_orig_sig := lower(regexp_replace(
    regexp_replace(v_orig_def, '^create\s+(unique\s+)?index\s+\S+\s+', '', 'i'),
    '\s+', ' ', 'g'
  ));
  v_dup_sig := lower(regexp_replace(
    regexp_replace(v_dup_def, '^create\s+(unique\s+)?index\s+\S+\s+', '', 'i'),
    '\s+', ' ', 'g'
  ));

  if v_orig_sig = v_dup_sig then
    raise notice 'VERIFIED EQUIVALENT: orig=[%], dup=[%]. Dropping redundant public.idx_listening_history_user_updated.', v_orig_def, v_dup_def;
    execute 'drop index if exists public.idx_listening_history_user_updated';
  else
    raise notice 'NOT EQUIVALENT — LEAVING BOTH UNTOUCHED: orig=[%], dup=[%].', v_orig_def, v_dup_def;
  end if;
end $$;
