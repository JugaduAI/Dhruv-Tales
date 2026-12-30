import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const ROOT = process.cwd();
const PHASE_4_SQL = fs.readFileSync(
  path.join(ROOT, 'supabase/migrations/20261230080000_phase4_database_api_optimization.sql'),
  'utf8'
);
const PHASE_4_ROLLBACK_SQL = fs.readFileSync(
  path.join(ROOT, 'supabase/rollback/20261230080000_phase4_database_api_optimization_rollback.sql'),
  'utf8'
);

const UID_CREATOR_A = '11111111-1111-4111-8111-111111111111';
const UID_CREATOR_B = '22222222-2222-4222-8222-222222222222';
const UID_ADMIN = '33333333-3333-4333-8333-333333333333';
const UID_LISTENER = '44444444-4444-4444-8444-444444444444';
const UID_BANNED = '55555555-5555-4555-8555-555555555555';

const BOOTSTRAP_SQL = `
  do $$
  begin
    if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
    if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
    if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
  end $$;

  create schema if not exists auth;
  create table if not exists auth.users (id uuid primary key);

  create or replace function auth.uid() returns uuid language sql stable as $$
    select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
  $$;
  create or replace function auth.role() returns text language sql stable as $$
    select coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), 'authenticated')
  $$;

  create table public.profiles (
    id uuid primary key references auth.users(id) on delete cascade,
    role text not null default 'listener',
    banned boolean not null default false,
    is_disabled boolean not null default false
  );

  create or replace function public.is_admin() returns boolean language sql stable security definer as $$
    select exists (select 1 from public.profiles where id = auth.uid() and role = 'admin' and not banned and not is_disabled)
  $$;
  create or replace function public.is_creator() returns boolean language sql stable security definer as $$
    select exists (select 1 from public.profiles where id = auth.uid() and role in ('creator', 'admin') and not banned and not is_disabled)
  $$;
  create or replace function public.is_not_banned() returns boolean language sql stable security definer as $$
    select exists (select 1 from public.profiles where id = auth.uid() and not banned and not is_disabled)
  $$;

  create table public.creator_requests (
    id uuid primary key,
    status text not null default 'pending'
  );

  create table public.creators (
    id text primary key,
    owner_uid uuid references auth.users(id) on delete set null
  );

  create table public.audit_logs (
    id text primary key
  );

  create table public.stories (
    id text primary key,
    creator_owner_uid uuid references auth.users(id) on delete set null,
    visibility text not null default 'draft',
    total_plays integer not null default 0,
    is_deleted boolean not null default false,
    updated_at timestamptz not null default now()
  );

  create table public.episodes (
    id text primary key,
    story_id text not null references public.stories(id) on delete cascade,
    creator_owner_uid uuid references auth.users(id) on delete set null,
    episode_number integer not null default 1,
    is_deleted boolean not null default false
  );

  create table public.listening_history (
    id text primary key,
    user_id uuid not null references auth.users(id) on delete cascade,
    story_owner_uid uuid references auth.users(id) on delete set null,
    completed boolean not null default false,
    updated_at timestamptz not null default now()
  );

  create table public.daily_unlocks (
    id text primary key,
    user_id uuid not null references auth.users(id) on delete cascade,
    created_at timestamptz not null default now()
  );

  -- Pre-existing Phase 1 index to confirm rollback leaves it untouched
  create index idx_preexisting_stories_visibility on public.stories (visibility);
`;

async function setClaims(db: PGlite, uid: string | null, role: string): Promise<void> {
  await db.exec(`
    select set_config('request.jwt.claim.sub', '${uid ?? ''}', false);
    select set_config('request.jwt.claim.role', '${role}', false);
  `);
}

describe('Phase 4 — Backend Query Hygiene & Edge Parity', () => {
  it('eliminates select(*) and select=* across audited backend runtime files', () => {
    const auditedBackendFiles = [
      'api/_lib/auth.ts',
      'api/_handlers/coins-wallet.ts',
      'api/_handlers/session-admin.ts',
      'api/_handlers/admin-analytics.ts',
      'api/_lib/universalEdgeHandler.ts',
      'api/create-order.ts',
      'api/verify-payment.ts',
    ];

    for (const rel of auditedBackendFiles) {
      const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.equal(
        /\.select\(\s*['"]\*['"]\s*\)/.test(content),
        false,
        `${rel} must not contain .select('*')`
      );
      assert.equal(/select=\*/.test(content), false, `${rel} must not contain select=*`);
    }
  });

  it('keeps worker.ts and api/_lib free of PGlite test-only imports', () => {
    for (const rel of ['worker.ts', 'api/_lib/universalEdgeHandler.ts', 'api/_lib/auth.ts']) {
      const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.equal(content.includes('@electric-sql/pglite'), false, `${rel} must not import PGlite`);
    }
  });
});

describe('Phase 4 — PostgreSQL Migration, RPC RBAC, EXPLAIN & Rollback (PGlite)', () => {
  it('applies idempotently, computes accurate aggregates with strict RBAC, and rolls back cleanly', async () => {
    const db = new PGlite();
    await db.exec(BOOTSTRAP_SQL);

    await db.exec(`
      insert into auth.users (id) values
        ('${UID_CREATOR_A}'), ('${UID_CREATOR_B}'), ('${UID_ADMIN}'),
        ('${UID_LISTENER}'), ('${UID_BANNED}');

      insert into public.profiles (id, role, banned, is_disabled) values
        ('${UID_CREATOR_A}', 'creator', false, false),
        ('${UID_CREATOR_B}', 'creator', false, false),
        ('${UID_ADMIN}', 'admin', false, false),
        ('${UID_LISTENER}', 'listener', false, false),
        ('${UID_BANNED}', 'creator', true, false);

      insert into public.creator_requests (id, status) values
        ('${UID_LISTENER}', 'pending'), ('${UID_CREATOR_A}', 'approved');
      insert into public.creators (id, owner_uid) values
        ('c_a', '${UID_CREATOR_A}'), ('c_b', '${UID_CREATOR_B}');
      insert into public.audit_logs (id) values ('a1'), ('a2'), ('a3');

      insert into public.stories (id, creator_owner_uid, visibility, total_plays, is_deleted) values
        ('s_a1', '${UID_CREATOR_A}', 'published', 120, false),
        ('s_a2', '${UID_CREATOR_A}', 'draft', 10, false),
        ('s_a_del', '${UID_CREATOR_A}', 'published', 50, true),
        ('s_b1', '${UID_CREATOR_B}', 'archived', 40, false);

      insert into public.episodes (id, story_id, creator_owner_uid, episode_number, is_deleted) values
        ('e_a1', 's_a1', '${UID_CREATOR_A}', 1, false),
        ('e_a2', 's_a1', '${UID_CREATOR_A}', 2, false),
        ('e_a_del', 's_a1', '${UID_CREATOR_A}', 3, true),
        ('e_b1', 's_b1', '${UID_CREATOR_B}', 1, false);

      insert into public.listening_history (id, user_id, story_owner_uid, completed) values
        ('h1', '${UID_LISTENER}', '${UID_CREATOR_A}', true),
        ('h2', '${UID_LISTENER}', '${UID_CREATOR_A}', false),
        ('h3', '${UID_CREATOR_B}', '${UID_CREATOR_A}', true),
        ('h4', '${UID_LISTENER}', '${UID_CREATOR_B}', false);

      insert into public.daily_unlocks (id, user_id) values ('d1', '${UID_LISTENER}');
    `);

    // 1. Apply migration twice to verify idempotency
    await db.exec(PHASE_4_SQL);
    await db.exec(PHASE_4_SQL);

    const idxRes = await db.query<{ indexname: string }>(`
      select indexname from pg_indexes
      where schemaname = 'public'
        and indexname in (
          'idx_stories_owner_active_updated',
          'idx_episodes_owner_active_num',
          'idx_listening_history_owner_updated',
          'idx_daily_unlocks_user_created'
        )
      order by indexname
    `);
    assert.equal(idxRes.rows.length, 4);

    // 2. Verify EXPLAIN parses cleanly against live schema with Phase 4 indexes
    const explainRes = await db.query<{ 'QUERY PLAN': string }>(`
      explain select id from public.stories
      where creator_owner_uid = '${UID_CREATOR_A}' and is_deleted = false
      order by updated_at desc
    `);
    assert.ok(explainRes.rows.length > 0);

    // 3. RBAC: anon/listener/creator rejected from get_admin_dashboard_counts()
    await setClaims(db, UID_LISTENER, 'authenticated');
    await assert.rejects(() => db.query(`select public.get_admin_dashboard_counts()`), /forbidden/);
    await setClaims(db, UID_CREATOR_A, 'authenticated');
    await assert.rejects(() => db.query(`select public.get_admin_dashboard_counts()`), /forbidden/);

    // 4. Admin gets exact counts in 1 RPC call
    await setClaims(db, UID_ADMIN, 'authenticated');
    const adminCountsRes = await db.query<{ res: Record<string, number> }>(
      `select public.get_admin_dashboard_counts() as res`
    );
    assert.deepEqual(adminCountsRes.rows[0].res, {
      users: 5,
      bannedUsers: 1,
      pendingRequests: 1,
      stories: 3,
      deletedStories: 1,
      episodes: 3,
      creators: 2,
      auditLogs: 3,
    });

    // 5. Creator studio summary: scoped strictly to caller, zero storage fields
    await setClaims(db, UID_CREATOR_A, 'authenticated');
    const creatorARes = await db.query<{ res: Record<string, unknown> }>(
      `select public.get_creator_studio_summary() as res`
    );
    assert.deepEqual(creatorARes.rows[0].res, {
      scopeOwnerUid: UID_CREATOR_A,
      totalStories: 2,
      publishedStories: 1,
      draftStories: 1,
      archivedStories: 0,
      totalEpisodes: 2,
      totalPlays: 130,
      uniqueListeners: 2,
      completedListens: 2,
    });
    assert.equal('storageBytes' in creatorARes.rows[0].res, false);
    assert.equal('quotaBytes' in creatorARes.rows[0].res, false);

    // Creator A cannot query Creator B's summary
    await assert.rejects(
      () => db.query(`select public.get_creator_studio_summary('${UID_CREATOR_B}'::uuid)`),
      /forbidden/
    );

    // Banned creator rejected
    await setClaims(db, UID_BANNED, 'authenticated');
    await assert.rejects(() => db.query(`select public.get_creator_studio_summary()`), /forbidden/);

    // Listener rejected
    await setClaims(db, UID_LISTENER, 'authenticated');
    await assert.rejects(() => db.query(`select public.get_creator_studio_summary()`), /forbidden/);

    // Admin with null gets platform-wide summary
    await setClaims(db, UID_ADMIN, 'authenticated');
    const platformRes = await db.query<{ res: Record<string, unknown> }>(
      `select public.get_creator_studio_summary(null) as res`
    );
    assert.equal(platformRes.rows[0].res.scopeOwnerUid, null);
    assert.equal(platformRes.rows[0].res.totalStories, 3);
    assert.equal(platformRes.rows[0].res.totalEpisodes, 3);
    assert.equal(platformRes.rows[0].res.totalPlays, 170);

    // 6. Rollback removes only Phase 4 objects, preserves existing rows & pre-existing index
    await db.exec(PHASE_4_ROLLBACK_SQL);
    await db.exec(PHASE_4_ROLLBACK_SQL); // idempotent rollback

    const afterRollbackIdx = await db.query<{ indexname: string }>(`
      select indexname from pg_indexes
      where schemaname = 'public'
        and indexname in (
          'idx_stories_owner_active_updated',
          'idx_episodes_owner_active_num',
          'idx_listening_history_owner_updated',
          'idx_daily_unlocks_user_created',
          'idx_preexisting_stories_visibility'
        )
    `);
    assert.deepEqual(
      afterRollbackIdx.rows.map((r) => r.indexname),
      ['idx_preexisting_stories_visibility']
    );

    const storyCount = await db.query<{ c: string }>(`select count(*)::text as c from public.stories`);
    assert.equal(storyCount.rows[0].c, '4');

    const rpcGone = await db.query<{ proname: string }>(`
      select proname from pg_proc
      where proname in ('get_admin_dashboard_counts', 'get_creator_studio_summary')
    `);
    assert.equal(rpcGone.rows.length, 0);

    // 7. Reapply cleanly after rollback
    await db.exec(PHASE_4_SQL);
    const reappliedIdx = await db.query<{ indexname: string }>(`
      select indexname from pg_indexes
      where schemaname = 'public'
        and indexname in (
          'idx_stories_owner_active_updated',
          'idx_episodes_owner_active_num',
          'idx_listening_history_owner_updated',
          'idx_daily_unlocks_user_created'
        )
    `);
    assert.equal(reappliedIdx.rows.length, 4);

    await db.close();
  });
});
