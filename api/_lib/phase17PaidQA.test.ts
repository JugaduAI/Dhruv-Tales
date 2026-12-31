import test from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {readFileSync} from 'node:fs';

// Disposable PostgreSQL. No URL, SDK, network, real customer or payment provider.
test('Paid QA 17 | isolated 100 and 5 Star wallets, duplicate credit, unlock, daily cap and draft', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create table wallets(
        user_id uuid primary key,
        stars int not null check (stars >= 0),
        lifetime_purchased int not null default 0,
        lifetime_spent int not null default 0,
        updated_at timestamptz default now()
      );
      create table transactions(
        id text primary key,
        user_id uuid not null,
        type text not null,
        stars int not null,
        balance_after int not null check (balance_after >= 0),
        amount_inr numeric,
        razorpay_order_id text,
        razorpay_payment_id text unique,
        note text,
        episode_id text,
        story_id text,
        creator_id text,
        created_at timestamptz default now()
      );
      create table stories(id text primary key, price_override_coins int, creator_id text);
      create table episodes(
        id text primary key,
        story_id text not null,
        is_deleted boolean default false,
        price_stars int not null,
        creator_owner_uid uuid,
        episode_number int not null,
        title text not null,
        media_url text
      );
      create table unlocks(
        id text primary key,
        user_id uuid not null,
        episode_id text not null,
        story_id text not null,
        creator_id text not null default '',
        price_paid_stars int not null,
        transaction_id text,
        unlocked_at timestamptz default now(),
        unique(user_id, episode_id)
      );
      insert into stories values ('qa-paid-17', null, 'creator-1'), ('s_override', 12, 'creator-1');
      insert into episodes(id, story_id, price_stars, episode_number, title, media_url) values
        ('ep15a', 'qa-paid-17', 15, 1, 'Ep 15 A', 'stories/s1/ep15a/v1.mp3'),
        ('ep15b', 'qa-paid-17', 15, 2, 'Ep 15 B', 'stories/s1/ep15b/v1.mp3'),
        ('ep20', 'qa-paid-17', 20, 3, 'Ep 20', 'stories/s1/ep20/v1.mp3'),
        ('ep_ovr', 's_override', 30, 1, 'Override Ep', 'stories/s_ovr/ep1/v1.mp3');
    `);

    const sql = readFileSync('supabase/schema.sql', 'utf8');
    for (const name of ['credit_stars', 'unlock_episode']) {
      const start = sql.indexOf('create or replace function public.' + name + '(');
      assert.ok(start >= 0);
      await db.exec(sql.slice(start, sql.indexOf('$$;', start) + 3));
    }

    const uA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const uB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const uC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

    const credit = async (uid: string, stars: number, pid: string) =>
      (await db.query<{ r: Record<string, unknown> }>(
        'select public.credit_stars($1,$2,49,$3,$4,null) r',
        [uid, stars, 'ord_' + pid, pid]
      )).rows[0].r;
    await db.exec(`
      create role anon; create role authenticated; create role service_role;
      create schema auth;
      create function auth.uid() returns uuid language sql as $$select '${uA}'::uuid$$;
      create function public.is_admin() returns boolean language sql as $$select false$$;
      create function public.is_not_banned() returns boolean language sql as $$select true$$;
      create table profiles(id uuid primary key,banned boolean default false,is_disabled boolean default false);
      insert into profiles(id) values ('${uA}'),('${uB}');
      alter table stories add column is_deleted boolean default false,add column visibility text default 'published';
      create table economy_settings(id text,daily_free_enabled boolean,daily_free_limit int);
      insert into economy_settings values('economy',true,1);
      create table daily_unlocks(id text primary key,user_id uuid,episode_id text,story_id text,unlock_date text,created_at timestamptz default now(),unique(user_id,episode_id));
      alter table daily_unlocks enable row level security;
      grant select,insert,update,delete on daily_unlocks to authenticated;
    `);
    const sql10=readFileSync('supabase/migrations/20261231110000_phase10_wallet.sql','utf8');
    await db.exec(sql10);
    await credit(uA,100,'pay_local17');
    const buy=async(ep:string,price:number,user=uA)=>(await db.query<{s:string}>("select public.unlock_episode_checked($1,$2,$3)->>'status' s",[user,ep,price])).rows[0].s;
    const daily=async(ep:string)=>(await db.query<{r:unknown}>("select claim_daily_episode('qa-paid-17',$1) r",[ep])).rows[0].r;

    await credit(uA,100,'pay_local17');
    await credit(uB,5,'pay_small17');
    const balance = async (uid:string) => (await db.query<{stars:number}>(
      'select stars from wallets where user_id=$1',[uid])).rows[0].stars;
    assert.equal(await balance(uA),100);
    assert.equal(await buy('ep15a',15,uB),'insufficient_balance');
    assert.equal(await balance(uB),5);
    assert.equal(await buy('ep15a',10),'price_changed');
    const attempts = await Promise.all(Array.from({length:20},()=>buy('ep15a',15)));
    assert.equal(attempts.filter(status => status==='unlocked').length,1);
    assert.equal(attempts.filter(status => status==='already_unlocked').length,19);
    assert.equal(await balance(uA),85);
    assert.equal((await db.query('select id from unlocks')).rows.length,1);
    assert.equal((await db.query("select id from transactions where episode_id='ep15a'")).rows.length,1);
    assert.equal(await daily('ep15a'),null);
    await db.exec('set role authenticated');
    const claim=await daily('ep15b');
    assert.ok(claim);
    assert.deepEqual(await daily('ep15b'),claim);
    assert.equal(await daily('ep20'),null);
    await db.exec('reset role');
    assert.equal(await buy('ep15b',15),'daily_access');
    await db.exec("update stories set visibility='draft' where id='qa-paid-17'");
    assert.equal(await buy('ep20',20),'episode_not_found');
    assert.equal(await balance(uA),85);
    assert.equal(await balance(uB),5);
  } finally { await db.close(); }
});
