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

const migration = fs.readFileSync('supabase/migrations/20261231090000_phase5_creator_analytics.sql','utf8');
const rollback = fs.readFileSync('supabase/rollback/20261231090000_phase5_creator_analytics_rollback.sql','utf8');
const third = '66666666-6666-4666-8666-666666666666';
const a=UID_CREATOR_A, b=UID_CREATOR_B;
const fixture = `
alter table public.creators add name text default 'Studio', add handle text, add language text, add followers_count int, add verified boolean, add folder_slug text;
alter table public.stories add creator_id text default '', add creator_name text, add language text;
create table public.site_settings(id text primary key,branding jsonb);
insert into public.site_settings values ('main','{}');
alter table public.episodes add title text default 'Title', add title_hi text default 'कथा';
alter table public.listening_history add story_id text, add episode_id text, add position_sec int, add duration_sec int, add unique(user_id,episode_id);
create index idx_listening_history_story_updated on public.listening_history(story_id,updated_at desc);
create index idx_episodes_story_num_active on public.episodes(story_id,episode_number) where is_deleted=false;
insert into auth.users values ('${a}'),('${b}'),('${third}'),('${UID_ADMIN}'),('${UID_LISTENER}'),('${UID_BANNED}');
insert into public.creators(id,owner_uid) values ('a','${a}'),('b','${b}'),('c','${third}');
insert into public.profiles(id,role,is_disabled) values
('${a}','creator',false),('${b}','creator',false),('${third}','creator',false),
('${UID_ADMIN}','admin',false),('${UID_LISTENER}','listener',false),('${UID_BANNED}','creator',true);
insert into auth.users select md5(i::text)::uuid from generate_series(1,100) i;
insert into public.stories(id,creator_owner_uid)
select 's'||i, '${a}' from generate_series(1,550) i;
insert into public.stories(id,creator_owner_uid) values ('b','${b}'),('c','${third}');
insert into public.episodes(id,story_id,creator_owner_uid,episode_number)
select 'e'||i, 's1','${a}',i from generate_series(1,150) i;
insert into public.episodes(id,story_id,creator_owner_uid,episode_number)
select 'other'||i, 's'||(2+i/500),'${a}',1+i%500 from generate_series(0,1999) i;
insert into public.listening_history(id,user_id,story_id,episode_id,story_owner_uid,position_sec,duration_sec,completed,updated_at)
select i||'-'||j,md5(j::text)::uuid,'s1','e'||i,'${a}',case when j<=50 then 18 else 6 end,18,j<=50,
  now()+i*interval '1 second' from generate_series(1,100) i cross join generate_series(1,100) j;
analyze public.listening_history;
`;
type Summary = {uniqueListeners:number; totalEpisodes:number; totalTrackedPlays:number; totalCompletions:number;
  avgProgressPct:number|null; episodes:{plays:number;episodeNumber:number;avgProgressPct:number|null}[]};
describe('Phase 5 PostgreSQL',()=>{
  it('checks migration, scope, accuracy, transfer, query shape, rollback and reapply',async()=>{
    const db=new PGlite();
    const read=async(id='s1',page=0)=>(await db.query<{data:Summary}>(
      'select public.get_creator_story_analytics_v5($1,$2) as data',[id,page])).rows[0].data;
    const login=(id:string|null)=>setClaims(db,id,'authenticated');
    try {
      await db.exec(BOOTSTRAP_SQL+fixture);
      await db.exec(PHASE_4_SQL);
      await db.exec(migration);
      await db.exec(migration);
      const ids = new Set<string>();
      for(let offset=0;offset<550;offset+=50) {
        const page = await db.query<{id:string}>('select id from public.stories where creator_owner_uid=$1 and is_deleted=false order by updated_at desc,id limit 50 offset $2',[a,offset]);
        for(const row of page.rows) ids.add(row.id);
      }
      assert.equal(ids.size,550);
      await login(a);
      const first=await read(), last=await read('s1',2);
      assert.deepEqual([first.totalEpisodes,first.totalTrackedPlays,first.totalCompletions,first.uniqueListeners,first.avgProgressPct],[150,10000,5000,100,67]);
      assert.equal(first.episodes[0].plays,100);
      assert.equal(first.episodes.length,50);
      assert.equal(last.totalTrackedPlays,10000);
      assert.equal(last.episodes[0].episodeNumber,101);
      assert.ok(last.episodes.every(e=>e.plays===0 && e.avgProgressPct===null));
      assert.ok(!JSON.stringify(first).includes('user_id'));
      const legacy=await db.query<{episode_id:string}>('select id,user_id,story_id,story_owner_uid,episode_id,1 as episode_number,position_sec,duration_sec,completed,updated_at from public.listening_history order by updated_at desc limit 500');
      assert.ok(!legacy.rows.some(r=>r.episode_id==='e1'));
      const plan=await db.query("explain select episode_id,count(*) from public.listening_history where story_id='s1' group by episode_id");
      console.log('Phase5 synthetic bytes',Buffer.byteLength(JSON.stringify(legacy.rows)),Buffer.byteLength(JSON.stringify(first)),plan.rows);
      const directory=()=>db.query<{data:{total:number;items:{episodes_count:number}[]}}>('select public.get_studio_directory_v5(0) data');
      await assert.rejects(directory(),/forbidden/);
      await assert.rejects(read('b'),/forbidden/);
      await assert.rejects(read('s1',-1),/invalid page/);
      for(const id of [UID_LISTENER,UID_BANNED,null,b]) {
        await login(id);
        await assert.rejects(read(),/forbidden/);
      }
      await db.exec('grant usage on schema auth to authenticated; grant select on public.creators,public.episodes,public.stories,public.site_settings to authenticated; set role authenticated');
      await login(UID_ADMIN);
      for(const tier of ['chief','co_chief','incharge','sentinel']) {
        await db.exec("reset role");
        await db.query("update public.site_settings set branding=jsonb_build_object('roleDirectory',jsonb_build_object($1::text,$2::text))",[UID_ADMIN,tier]);
        await db.exec('set role authenticated');
        if(tier.includes('chief')) {
          assert.equal((await read()).totalTrackedPlays,10000);
          const counts=(await directory()).rows[0].data;
          assert.equal(counts.total,3);
          assert.equal(counts.items[0].episodes_count,2150);
        }
        else { await assert.rejects(read(),/forbidden/); await assert.rejects(directory(),/forbidden/); }
      }
      await db.exec("reset role; set role anon");
      await assert.rejects(read(),/permission denied/);
      await db.exec('reset role');
      await db.query("update public.stories set creator_owner_uid=$1 where id='s1'",[b]);
      await login(a);
      await assert.rejects(read(),/forbidden/);
      await login(b);
      await db.exec('set role authenticated');
      assert.equal((await read()).totalTrackedPlays,10000);
      await db.exec('reset role');
      await db.exec("update public.listening_history set duration_sec=0 where episode_id='e1'; update public.listening_history set position_sec=900 where episode_id='e2';");
      const changed=await read();
      assert.equal(changed.episodes[0].avgProgressPct,null);
      assert.equal(changed.episodes[1].avgProgressPct,100);
      assert.equal(changed.totalCompletions,5000);
      await db.exec(rollback);
      await assert.rejects(read(),/does not exist/);
      await db.query('select public.get_creator_studio_summary(null)');
      assert.equal((await db.query<{n:number}>('select count(*)::int n from public.listening_history')).rows[0].n,10000);
      await db.exec(migration);
      assert.equal((await read()).totalTrackedPlays,10000);
    } finally {await db.close();}
  });
});
