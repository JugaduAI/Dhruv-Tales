import test from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {readFileSync} from 'node:fs';
import {handleUniversalEdgeApiRequest} from './universalEdgeHandler.js';
import {reconcilePendingPayment,WalletSyncCoordinator} from '../../src/services/coins/walletSync.js';
import {mapTransactionRow} from './dbMappers.js';

test('Phase 10 checkout interrupted before callback matches only this order, bypasses fresh cache',async()=>{
  const uid='buyer', ref={uid,orderId:'order_QA',expectedStars:50,createdAt:1,expiresAt:9999999999999,packageId:'test'};
  const c=new WalletSyncCoordinator();
  const wallet={uid,balance:150,lifetimePurchased:150,lifetimeSpent:0,updatedAt:1};
  c.applyConfirmedMutation(uid,wallet);
  let calls=0;
  const result=await reconcilePendingPayment({ref,isActive:()=>true,delaysMs:[0,0,0],fetchWallet:async()=>{
    const read=await c.runFetch(uid,'reconcile_payment',async()=>{
      calls++;
      return {wallet:{...wallet,balance:200},transactions:[mapTransactionRow({
        id:'rzp_pay_abc',user_id:calls===2?'someoneElse':uid,stars:50,type:'purchase',
        razorpay_order_id:calls===1?'order_Other':'order_QA'
      })]};
    },{force:true,staleAfterMs:15000});
    assert.ok(read.accepted && read.data);
    return read.data;
  }});
  assert.equal(calls,3);
  assert.equal(result.status,'confirmed');
  assert.equal(result.wallet?.balance,200);
  const source=readFileSync('src/services/payments/razorpayClient.ts','utf8');
  assert.ok(source.indexOf('savePendingPaymentRef({')<source.indexOf('rzp.open()'));
});

test('Phase 10 price read outage never calls spending RPC',async()=>{
  const originalFetch = globalThis.fetch;
  let rpcCalled = false;
  try {
    const uid = '11111111-1111-4111-8111-111111111111';
    globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/auth/v1/user')) {
        return Response.json({ id: uid, email: 'qa@example.com' });
      }
      if (url.includes('/rest/v1/profiles')) {
        return Response.json([{ id: uid, role: 'listener', banned: false, is_disabled: false }]);
      }
      if (url.includes('/rest/v1/episodes')) {
        return new Response(null,{status:503});
      }
      if (url.includes('/rest/v1/unlocks')) {
        return Response.json([]);
      }
      if (url.includes('/rest/v1/stories')) {
        return Response.json([{ price_override_coins: null }]);
      }
      if (url.includes('/rest/v1/rpc/unlock_episode')) {
        rpcCalled = true;
        return Response.json({ status: 'unlocked' });
      }
      return Response.json([]);
    };

    const res = await handleUniversalEdgeApiRequest(
      new Request('https://tales.example.com/api/coins/unlock', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer test-jwt',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ episodeId: 'ep-1', expectedPrice: 15 }),
      }),
      {
        SUPABASE_URL: 'https://proj.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'srv-key',
      }
    );

    assert.ok(res);

    assert.ok(res.status>=500);
    assert.equal(rpcCalled,false);
  } finally { globalThis.fetch=originalFetch; }
});

test('Phase 10 migration, price lock, repeated requests, allowance, RLS and rollback',async()=>{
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
      insert into stories values ('s1', null, 'creator-1'), ('s_override', 12, 'creator-1');
      insert into episodes(id, story_id, price_stars, episode_number, title, media_url) values
        ('ep15a', 's1', 15, 1, 'Ep 15 A', 'stories/s1/ep15a/v1.mp3'),
        ('ep15b', 's1', 15, 2, 'Ep 15 B', 'stories/s1/ep15b/v1.mp3'),
        ('ep20', 's1', 20, 3, 'Ep 20', 'stories/s1/ep20/v1.mp3'),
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
    const unlock = async (uid: string, ep: string) =>
      (await db.query<{ r: Record<string, unknown> }>(
        'select public.unlock_episode($1,$2) r',
        [uid, ep]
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
    await db.exec(sql10);await db.exec(sql10);
    await credit(uA,100,'pay_check');
    const buy=async(ep:string,price:number,user=uA)=>(await db.query<{s:string}>("select public.unlock_episode_checked($1,$2,$3)->>'status' s",[user,ep,price])).rows[0].s;
    const daily=async(ep:string)=>(await db.query<{r:unknown}>("select claim_daily_episode('s1',$1) r",[ep])).rows[0].r;
    await db.exec("update episodes set price_stars=40 where id='ep15a'");
    assert.equal(await buy('ep15a',15),'price_changed');
    await db.exec("update stories set is_deleted=true where id='s1'");
    assert.equal(await buy('ep15a',40),'episode_not_found');
    assert.equal(await daily('ep15b'),null);
    await db.exec("update stories set is_deleted=false where id='s1'");
    assert.equal(await buy('ep_ovr',10),'price_changed');
    assert.equal(await buy('ep15a',40),'unlocked');
    assert.equal(await buy('ep15a',15),'already_unlocked');
    assert.equal(await daily('ep15a'),null);
    await db.exec('set role authenticated');
    const granted=await daily('ep15b');assert.ok(granted);
    assert.deepEqual(await daily('ep15b'),granted);
    assert.equal(await daily('ep20'),null);
    await assert.rejects(db.exec("insert into daily_unlocks(id) values('manual')"));
    await assert.rejects(buy('ep15b',15));
    await db.exec('reset role');
    assert.equal(await buy('ep15b',15),'daily_access');
    await credit(uB,100,'pay_repeat');
    const results=await Promise.all(Array.from({length:20},()=>buy('ep15b',15,uB)));
    assert.equal(results.filter(x=>x==='unlocked').length,1);
    assert.deepEqual((await db.query('select stars,lifetime_spent from wallets order by user_id')).rows,[{stars:60,lifetime_spent:40},{stars:85,lifetime_spent:15}]);
    await db.exec(readFileSync('supabase/rollback/20261231110000_phase10_wallet_rollback.sql','utf8'));
    assert.equal((await db.query('select * from daily_unlocks')).rows.length,1);
    assert.equal((await db.query('select * from unlocks')).rows.length,2);
    assert.equal((await db.query('select * from transactions')).rows.length,4);
  } finally {await db.close();}
});

import {reconcileWalletOrders} from '../../src/services/coins/walletSync.js';
test('Phase 10 batch reconciliation stops after the exact orders, cancellation or retry cap',async()=>{
  const uid='buyer';
  let refs=['order_A','order_B'].map(orderId=>({uid,orderId,expectedStars:50,createdAt:0,expiresAt:9999999999999,packageId:'qa'}));
  let calls=0;
  const controller=new AbortController();
  const opts={uid,signal:controller.signal,pending:()=>refs,delays:[0,0,0,0],
    read:async()=>{calls++;return {
      wallet:{uid,balance:200,lifetimePurchased:200,lifetimeSpent:0,updatedAt:1},
      transactions:[mapTransactionRow({id:'rzp_pay_abc',user_id:uid,stars:50,type:'purchase',
        razorpay_order_id:calls===1?'order_B':'order_A'})]}},
    confirmed:(ref:{orderId?:string})=>{refs=refs.filter(x=>x.orderId!==ref.orderId)}};
  const initial=refs;
  await reconcileWalletOrders(opts);assert.equal(calls,2);assert.equal(refs.length,0);
  refs=initial;
  await reconcileWalletOrders({...opts,read:async()=>{calls++;throw Error('offline')}});
  assert.equal(calls,6);
  controller.abort();await reconcileWalletOrders(opts);assert.equal(calls,6);
});
