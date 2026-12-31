import {PGlite} from '@electric-sql/pglite';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {handleUniversalEdgeApiRequest as route} from './universalEdgeHandler.js';
import {maxRecoveryBytes} from './paymentRecovery.js';

const uid='11111111-1111-4111-8111-111111111111';
const env={RAZORPAY_KEY_ID:'rzp_test_local',RAZORPAY_KEY_SECRET:'fixture-api',
  RAZORPAY_WEBHOOK_SECRET:'fixture-hook',SUPABASE_URL:'https://db.invalid',SUPABASE_SERVICE_ROLE_KEY:'fixture'};
const pid='pay_Example01',oid='order_Example01';
const sign=(s:string)=>createHmac('sha256',env.RAZORPAY_WEBHOOK_SECRET).update(s).digest('hex');
const event=(name:string)=>JSON.stringify({event:name,payload:{payment:{entity:{id:pid}},
  refund:{entity:{payment_id:pid}}}},null,2);
const hook=(name='payment.captured',body=event(name),sig=sign(body),config=env)=>
  route(new Request('https://test.invalid/api/razorpay-webhook',{method:'POST',body,
    headers:{'x-razorpay-signature':sig,'x-razorpay-event-id':'evt_qa'}}),config);
const admin=(action='inspect',confirm=false)=>route(new Request('https://test.invalid/api/admin/payment-recovery',
  {method:'POST',headers:{authorization:'Bearer fixture'},body:JSON.stringify({action,confirm,paymentId:pid,
    stars:999,uid:'untrusted'})}),env);
async function result(r:Promise<Response|null>){
  const res=await r;assert.ok(res);assert.equal(res.status,200);
  return await res.json() as {status:string;items?:{status:string}[]};
}

function fixture(t:import('node:test').TestContext,db?:PGlite){
  const f={tier:'chief',role:'admin',blocked:false,unavailable:false,credits:0,audits:0,auditDown:false,lastAudit:'',
    order:{id:oid,amount:4900,amount_paid:4900,status:'paid',currency:'INR',
      notes:{packageId:'starter',buyerUid:uid,stars:'50'}},
    payment:{id:pid,order_id:oid,status:'captured',captured:true,amount:4900,currency:'INR',
      amount_refunded:0,refund_status:null as string|null}};
  t.mock.method(globalThis,'fetch',async(input:string,init:RequestInit)=>{
    const u=new URL(input),path=u.pathname;
    const reply=Response.json.bind(Response);
    if(path==='/auth/v1/user')return reply({id:uid});
    if(path.endsWith('/sessions'))return reply([]);
    if(path.endsWith('/profiles'))return reply([{id:uid,role:f.role,banned:false,is_disabled:f.blocked}]);
    if(path.endsWith('/site_settings'))return reply([{branding:{roleDirectory:{[uid]:f.tier}}}]);
    if(path.endsWith('/payments'))return reply({items:[{...f.payment,email:'private'}]});
    if(path.endsWith('/payments/'+pid))return f.unavailable?new Response('',{status:503}):reply(f.payment);
    if(path.endsWith('/orders/'+oid))return reply(f.order);
    if(path.endsWith('/transactions'))return reply(f.credits?[{user_id:uid,type:'purchase',stars:50,
      razorpay_order_id:oid,razorpay_payment_id:pid,amount_inr:49}]:[]);
    if(path.endsWith('/coin_packages'))return reply([{id:'starter',coins:45,bonus_coins:5,price_inr:49,active:true}]);
    if(path.endsWith('/audit_logs')){
      f.audits++;
      if(f.auditDown)return new Response(null,{status:503});
      f.lastAudit=JSON.parse(String(init.body)).details.status;
      assert.doesNotMatch(String(init.body),/fixture-hook|fixture-api|signature|private/);
      return new Response(null,{status:201});
    }
    if(path.endsWith('/rpc/credit_stars')){
      const data=JSON.parse(String(init.body));
      assert.equal(data.p_user,uid);assert.equal(data.p_stars,50);assert.equal(data.p_payment_id,pid);
      if(db){
        const r=await db.query<{value:unknown}>('select public.credit_stars($1,$2,$3,$4,$5,$6) value',
          [data.p_user,data.p_stars,data.p_amount_inr,data.p_order_id,data.p_payment_id,data.p_note]);
        return reply(r.rows[0].value);
      }
      f.credits++;
      return reply({status:'credited',wallet:{uid,balance:50},
        transaction:{uid,type:'purchase',amount:50,id:'rzp_'+pid,balanceAfter:50}});
    }
    throw Error('Unexpected fixture request');
  });
  return f;
}
test('webhook verifies original bytes, rejects bad signatures, oversized payloads and live mode',async t=>{
  const f=fixture(t),raw=event('payment.captured');
  assert.equal((await hook('',raw+' ',sign(raw)))?.status,401);
  assert.equal((await hook('',raw,'bad'))?.status,401);
  assert.equal((await hook('','x'.repeat(maxRecoveryBytes+1)))?.status,413);
  assert.equal((await hook('',raw,sign(raw),{...env,RAZORPAY_KEY_ID:'rzp_live_fixture'}))?.status,503);
  assert.equal((await hook('',raw,sign(raw),{...env,RAZORPAY_WEBHOOK_SECRET:''}))?.status,503);
  assert.equal((await result(hook('unknown'))).status,'ignored');
  assert.equal(f.credits,0);
});
test('browser closed, duplicate delivery and checkout-first all converge to one ledger entry',async t=>{
  const f=fixture(t);
  assert.equal((await result(hook())).status,'credited');
  assert.equal((await result(hook())).status,'already_processed');
  assert.equal((await result(admin('recover',true))).status,'already_processed');
  assert.equal(f.credits,1);
  assert.ok(f.audits>=1);
});
test('late failure, refund and partial refund do not debit or grant Stars',async t=>{
  const f=fixture(t);
  assert.equal((await result(hook('payment.failed'))).status,'failed');
  assert.equal((await result(hook('refund.processed'))).status,'refund_review');
  f.payment.amount_refunded=100;f.payment.refund_status='partial';
  assert.equal((await result(hook())).status,'refund_review');
  f.payment.status='refunded';f.payment.refund_status='full';
  assert.equal((await result(admin('recover',true))).status,'refund_review');
  assert.equal(f.credits,0);
});
test('pending provider, wrong metadata, disabled buyer and mismatched price fail closed',async t=>{
  const f=fixture(t);
  f.unavailable=true;assert.equal((await hook())?.status,503);
  f.unavailable=false;f.payment.status='authorized';assert.equal((await hook())?.status,503);
  f.payment.status='captured';f.order.notes.stars='80';assert.equal((await result(hook())).status,'review');
  f.order.notes.stars='50';f.blocked=true;assert.equal((await result(hook())).status,'review');
  f.blocked=false;f.payment.amount=1;assert.equal((await result(hook())).status,'review');
  assert.equal(f.credits,0);
});
test('recovery requires economy role and explicit confirmation, lists omit contacts',async t=>{
  const f=fixture(t);
  for(const role of ['listener','creator']){f.role=role;assert.equal((await admin())?.status,403);}
  f.role='admin';f.tier='incharge';assert.equal((await admin('recover',true))?.status,403);
  f.tier='co_chief';
  const list=await result(admin('recent'));assert.equal(list.items?.length,1);
  assert.doesNotMatch(JSON.stringify(list),/private/);
  assert.equal((await result(admin())).status,'missing');
  assert.equal((await admin('recover'))?.status,400);
  assert.equal(f.credits,0);
  assert.equal((await result(admin('recover',true))).status,'credited');
  assert.equal((await result(hook())).status,'already_processed');
  assert.equal(f.credits,1);
});

test('two recovery requests and checkout converge via the actual SQL, then replay spends once',async t=>{
  const db=new PGlite();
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

    // Both recovery reads see no transaction, as when concurrent requests begin before commit.
    fixture(t,db);
    const checkout=db.query("select public.credit_stars($1,50,49,$2,$3,null)",[uid,oid,pid]);
    const [,web,manual]=await Promise.all([checkout,result(hook()),result(admin('recover',true))]);
    assert.equal(web.status,'already_processed');
    assert.equal(manual.status,'already_processed');
    const unlock=async()=> (await db.query<{s:string}>(
      "select public.unlock_episode($1,'paid')->>'status' s",[uid])).rows[0].s;
    assert.equal(await unlock(),'unlocked');
    assert.equal(await unlock(),'already_unlocked');
    assert.deepEqual((await db.query(`select stars,lifetime_purchased,lifetime_spent,
      (select count(*)::int from transactions) entries,(select count(*)::int from unlocks) entitlements
      from wallets`)).rows,[{stars:35,lifetime_purchased:50,lifetime_spent:15,entries:2,entitlements:1}]);
  } finally {await db.close();}
});

test('failed refund has its own audit outcome and never reverses the purchase',async t=>{
  const f=fixture(t);
  await result(hook());
  for(const name of ['refund.failed','refund.failed','refund.processed']){
    const status=name==='refund.failed'?'refund_failed_review':'refund_review';
    assert.equal((await result(hook(name))).status,status);
    assert.equal(f.lastAudit,status);
  }
  assert.equal(f.credits,1);
});
test('refunded status alone flags the recent list and blocks recovery',async t=>{
  const f=fixture(t);
  f.payment.status='refunded';
  assert.equal((await result(admin('recent'))).items?.[0]?.status,'refund_review');
  assert.equal((await result(admin('recover',true))).status,'refund_review');
  assert.equal(f.credits,0);
});
test('audit outage after credit then webhook retry never credits twice',async t=>{
  const f=fixture(t);
  f.auditDown=true;
  assert.equal((await hook())?.status,503);
  assert.equal(f.credits,1);
  f.auditDown=false;
  assert.equal((await result(hook())).status,'already_processed');
  assert.equal(f.lastAudit,'already_processed');
  assert.equal(f.credits,1);
});
test('failed checkout replay without browser callback cannot create a purchase',async t=>{
  const f=fixture(t);
  f.payment.status='failed';f.payment.captured=false;
  for(let i=0;i<2;i++)assert.equal((await result(hook('payment.failed'))).status,'failed');
  assert.equal(f.credits,0);
});
