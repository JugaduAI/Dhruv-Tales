import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {PGlite} from '@electric-sql/pglite';
import {confirmedCredit, validUnlockResult} from './starResults.js';

test('unknown, incomplete and mismatched results cannot announce success',()=>{
  for(const status of ['pending','failed','credited','unlocked','already_processed','already_unlocked',null]){
    const result={status,wallet:{uid:'a',balance:15}};
    assert.equal(confirmedCredit(result,'a',15,'pay_qa'),false);
    assert.equal(validUnlockResult(result,'a','ep'),false);
  }
});

test('actual Star RPCs preserve one credit, one debit, replay and atomic rollback',async()=>{
  const db = new PGlite();
  try {
    await db.exec(`
      create table wallets(user_id uuid primary key, stars int, lifetime_purchased int,
        lifetime_spent int, updated_at timestamptz default now());
      create table transactions(id text primary key,user_id uuid,type text,stars int,
        balance_after int,amount_inr numeric,razorpay_order_id text,razorpay_payment_id text unique,
        note text,episode_id text,story_id text,creator_id text,created_at timestamptz default now());
      create table stories(id text primary key,price_override_coins int,creator_id text);
      create table episodes(id text primary key,story_id text,is_deleted boolean default false,
        price_stars int,creator_owner_uid uuid,episode_number int,title text);
      create table unlocks(id text primary key,user_id uuid,episode_id text,story_id text,
        creator_id text,price_paid_stars int,transaction_id text,unlocked_at timestamptz default now(),
        unique(user_id,episode_id), constraint simulate_write_failure check(episode_id <> 'broken'));
      insert into stories values('qa',null,'owner');
      insert into episodes(id,story_id,price_stars,episode_number,title) values
        ('paid','qa',15,1,'Paid'),('free','qa',0,2,'Free'),('costly','qa',100,3,'Costly'),
        ('broken','qa',5,4,'Broken');
    `);
    const sql=readFileSync('supabase/schema.sql','utf8');
    for(const name of ['credit_stars','unlock_episode']){
      const start=sql.indexOf('create or replace function public.'+name+'(');
      assert.ok(start>=0);
      await db.exec(sql.slice(start,sql.indexOf('$$;',start)+3));
    }
    const uid='11111111-1111-4111-8111-111111111111';
    const credit=async()=> (await db.query<{r:Record<string,unknown>}>(
      "select public.credit_stars($1,50,49,'order_qa','pay_qa',null) r",[uid])).rows[0].r;
    const unlock=async(id:string)=> (await db.query<{r:Record<string,unknown>}>(
      "select public.unlock_episode($1,$2) r",[uid,id])).rows[0].r;
    const first=await credit();
    assert.equal(first.status,'credited');
    assert.ok(confirmedCredit(first,uid,50,'pay_qa'));
    assert.equal(confirmedCredit(first,'other',50,'pay_qa'),false);
    for(const [id,status] of [['paid','unlocked'],['paid','already_unlocked'],['free','free_episode'],
        ['costly','insufficient_balance'],['missing','episode_not_found']]){
      const r=await unlock(id);
      assert.equal(r.status,status);
      assert.ok(validUnlockResult(r,uid,id));
      if(id==='costly') assert.equal(r.shortfall,65);
      if(id==='paid') assert.equal(validUnlockResult(r,uid,'other'),false);
    }
    const retry=await credit();
    assert.equal(retry.status,'already_processed');
    assert.ok(confirmedCredit(retry,uid,50,'pay_qa'));
    await assert.rejects(unlock('broken'),/simulate_write_failure/);
    assert.deepEqual((await db.query(`select stars,lifetime_spent,lifetime_purchased,
      (select count(*)::int from transactions) txs,(select count(*)::int from unlocks) unlocked
      from wallets`)).rows,[{stars:35,lifetime_spent:15,lifetime_purchased:50,txs:2,unlocked:1}]);
  } finally {await db.close();}
});
