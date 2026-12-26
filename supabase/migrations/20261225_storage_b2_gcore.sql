-- =============================================================================
-- Dhruv Tales — Backblaze B2 & Gcore CDN Storage Abstraction Migration
-- Additive and idempotent ONLY. Does NOT modify existing stories, episodes,
-- users, wallets, unlocks, or listening history.
-- Run in the Supabase SQL Editor (https://supabase.com/dashboard).
-- =============================================================================

-- 1. Storage Object Registry (stores relative object paths ONLY — never URLs/secrets)
create table if not exists public.storage_objects (
  id uuid primary key default gen_random_uuid(),
  object_path text not null unique,
  story_id text not null,
  episode_id text,
  owner_uid uuid references auth.users(id) on delete set null,
  provider text not null default 'backblaze',
  category text not null check (category in ('audio', 'video', 'thumbnail')),
  mime_type text not null default 'application/octet-stream',
  size_bytes bigint not null default 0 check (size_bytes >= 0),
  etag text,
  sha256 text,
  version integer not null default 1 check (version >= 1),
  status text not null default 'active' check (status in ('active', 'deleted', 'migrated')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_storage_objects_story on public.storage_objects (story_id);
create index if not exists idx_storage_objects_episode on public.storage_objects (episode_id);
create index if not exists idx_storage_objects_owner on public.storage_objects (owner_uid);
create index if not exists idx_storage_objects_status on public.storage_objects (status);

-- 2. Daily & Monthly Measured Usage Telemetry (distinguishes origin vs CDN)
create table if not exists public.storage_usage_daily (
  usage_date date primary key,
  origin_bytes bigint not null default 0 check (origin_bytes >= 0),
  cdn_bytes bigint not null default 0 check (cdn_bytes >= 0),
  class_b_ops bigint not null default 0 check (class_b_ops >= 0),
  class_c_ops bigint not null default 0 check (class_c_ops >= 0),
  cdn_requests bigint not null default 0 check (cdn_requests >= 0),
  cache_hits bigint not null default 0 check (cache_hits >= 0),
  cache_misses bigint not null default 0 check (cache_misses >= 0),
  updated_at timestamptz not null default now()
);

-- Atomic increment RPC called strictly by server service role
create or replace function public.increment_storage_usage_daily(
  p_usage_date date,
  p_origin_bytes bigint default 0,
  p_cdn_bytes bigint default 0,
  p_class_b_ops bigint default 0,
  p_class_c_ops bigint default 0,
  p_cdn_requests bigint default 0,
  p_cache_hits bigint default 0,
  p_cache_misses bigint default 0
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.storage_usage_daily (
    usage_date,
    origin_bytes,
    cdn_bytes,
    class_b_ops,
    class_c_ops,
    cdn_requests,
    cache_hits,
    cache_misses,
    updated_at
  )
  values (
    p_usage_date,
    greatest(0, p_origin_bytes),
    greatest(0, p_cdn_bytes),
    greatest(0, p_class_b_ops),
    greatest(0, p_class_c_ops),
    greatest(0, p_cdn_requests),
    greatest(0, p_cache_hits),
    greatest(0, p_cache_misses),
    now()
  )
  on conflict (usage_date) do update set
    origin_bytes = public.storage_usage_daily.origin_bytes + greatest(0, excluded.origin_bytes),
    cdn_bytes = public.storage_usage_daily.cdn_bytes + greatest(0, excluded.cdn_bytes),
    class_b_ops = public.storage_usage_daily.class_b_ops + greatest(0, excluded.class_b_ops),
    class_c_ops = public.storage_usage_daily.class_c_ops + greatest(0, excluded.class_c_ops),
    cdn_requests = public.storage_usage_daily.cdn_requests + greatest(0, excluded.cdn_requests),
    cache_hits = public.storage_usage_daily.cache_hits + greatest(0, excluded.cache_hits),
    cache_misses = public.storage_usage_daily.cache_misses + greatest(0, excluded.cache_misses),
    updated_at = now();
end;
$$;

revoke all on function public.increment_storage_usage_daily(date, bigint, bigint, bigint, bigint, bigint, bigint, bigint) from public;
grant execute on function public.increment_storage_usage_daily(date, bigint, bigint, bigint, bigint, bigint, bigint, bigint) to service_role;

-- 3. Configurable Free-Tier Limits & Hard-Limit Protection
create table if not exists public.storage_settings (
  id text primary key default 'main',
  storage_limit_bytes bigint not null default 10737418240, -- 10 GB B2 Free
  daily_origin_bandwidth_limit_bytes bigint not null default 1073741824, -- 1 GB/day B2 Free
  monthly_cdn_bandwidth_limit_bytes bigint not null default 1099511627776, -- 1 TB/mo Gcore Free
  daily_class_b_limit integer not null default 2500,
  daily_class_c_limit integer not null default 2500,
  monthly_cdn_requests_limit bigint not null default 1000000000,
  enforce_hard_limits boolean not null default true,
  hard_stop_percent integer not null default 95 check (hard_stop_percent >= 50 and hard_stop_percent <= 100),
  updated_by_uid uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);

insert into public.storage_settings (id) values ('main') on conflict (id) do nothing;

-- 4. Migration Run Checkpoints (for resumable, non-destructive cross-provider migration)
create table if not exists public.storage_migrations (
  id uuid primary key default gen_random_uuid(),
  started_by_uid uuid references auth.users(id) on delete set null,
  source_provider text not null,
  source_bucket text not null,
  destination_provider text not null,
  destination_bucket text not null,
  dry_run boolean not null default true,
  status text not null default 'completed',
  total_scanned integer not null default 0,
  copied_count integer not null default 0,
  skipped_count integer not null default 0,
  failed_count integer not null default 0,
  bytes_transferred bigint not null default 0,
  migrated_keys jsonb not null default '[]'::jsonb,
  summary jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_storage_migrations_created on public.storage_migrations (created_at desc);

-- 5. Row Level Security (RLS)
alter table public.storage_objects enable row level security;
alter table public.storage_usage_daily enable row level security;
alter table public.storage_settings enable row level security;
alter table public.storage_migrations enable row level security;

-- Admins can inspect all storage metadata; creators can read only their own uploads
drop policy if exists "storage_objects_admin_or_owner_select" on public.storage_objects;
create policy "storage_objects_admin_or_owner_select"
  on public.storage_objects for select
  using (
    owner_uid = auth.uid()
    or exists (select 1 from public.profiles p where p.id = auth.uid() and p.role = 'admin')
  );

drop policy if exists "storage_usage_daily_admin_select" on public.storage_usage_daily;
create policy "storage_usage_daily_admin_select"
  on public.storage_usage_daily for select
  using (exists (select 1 from public.profiles p where p.id = auth.uid() and p.role = 'admin'));

drop policy if exists "storage_settings_admin_select" on public.storage_settings;
create policy "storage_settings_admin_select"
  on public.storage_settings for select
  using (exists (select 1 from public.profiles p where p.id = auth.uid() and p.role = 'admin'));

drop policy if exists "storage_migrations_admin_select" on public.storage_migrations;
create policy "storage_migrations_admin_select"
  on public.storage_migrations for select
  using (exists (select 1 from public.profiles p where p.id = auth.uid() and p.role = 'admin'));

-- All writes are strictly restricted to server-side service role (no anon/authenticated write policies).
