import { isValidId, isValidUuid } from './dbMappers.js';
import { confirmedCredit } from './starResults.js';
import { resolveRazorpayCredentials, type RazorpayEnv } from './razorpayCore.js';

type Row = Record<string, unknown>;
const record = (v:unknown):v is Row => !!v && typeof v === 'object' && !Array.isArray(v);
const paymentId = (v:unknown):v is string => typeof v === 'string' && /^pay_[a-zA-Z0-9]{1,76}$/.test(v);
type Config = {url:string; serviceRoleKey:string};
type Actor = { uid:string } | null;
export const recoveryRoutes = ['/api/razorpay-webhook','/api/admin/payment-recovery'];
export const maxRecoveryBytes = 131072;

async function readBytes(request:Request) {
  const reader=request.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const out=new Uint8Array(maxRecoveryBytes);
  let length=0;
  for (;;) {
    const {done,value}=await reader.read();
    if (done) return out.slice(0,length);
    if (length+value.length>out.length) { await reader.cancel(); return null; }
    out.set(value,length);
    length+=value.length;
  }
}

export async function validWebhook(raw:Uint8Array, signature:string, secret:string) {
  if (!secret || !/^[a-f0-9]{64}$/i.test(signature)) return false;
  const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(secret),
    {name:'HMAC',hash:'SHA-256'},false,['verify']);
  const mac=Uint8Array.from(signature.match(/../g)!, pair=>parseInt(pair,16));
  return crypto.subtle.verify('HMAC',key,mac,new Uint8Array(raw));
}

async function requestJson(url:string, headers:Record<string,string>, body?:Row) {
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),4000);
  try {
    const res=await fetch(url,{method:body?'POST':'GET',headers,redirect:'manual',
      signal:controller.signal,body:body?JSON.stringify(body):undefined});
    if(!res.ok) throw new Error('Provider or database unavailable');
    return body && headers.Prefer ? null : await res.json();
  } finally {clearTimeout(timer);}
}

export async function paymentRecovery(request:Request, env:RazorpayEnv, cfg:Config,
  actor:Actor, secret:string, cors:Record<string,string>) {
  const reply=(data:Row,status=200)=>Response.json(data,{status,headers:{...cors,'Cache-Control':'private, no-store'}});
  const fail=(status:number,error:string)=>reply({error},status);
  if(request.method!=='POST') return fail(405,'POST required.');
  const webhook=new URL(request.url).pathname.replace(/\/+$/,'')===recoveryRoutes[0];
  if(!webhook&&!actor) return fail(403,'Access denied.');
  try {
    const creds=await resolveRazorpayCredentials(env);
    // Phase 8 is isolated from live payment processing even when a live key is available.
    if(!creds?.keyId.startsWith('rzp_test_')||!cfg.url||!cfg.serviceRoleKey)
      return fail(503,'Test recovery is not configured.');
    const bytes=await readBytes(request);
    if(!bytes) return fail(413,'Payload too large.');
    if(webhook) {
      if(!secret || secret===creds.keySecret) return fail(503,'Webhook configuration required.');
      if(!await validWebhook(bytes,request.headers.get('x-razorpay-signature')||'',secret))
        return fail(401,'Invalid webhook signature.');
    }
    let body:unknown;
    try {body=JSON.parse(new TextDecoder().decode(bytes));} catch {return fail(400,'Invalid JSON.');}
    if(!record(body)) return fail(400,'Invalid request.');
    const provider=(path:string)=>requestJson('https://api.razorpay.com/v1/'+path,{
      Authorization:'Basic '+btoa(creds.keyId+':'+creds.keySecret),Accept:'application/json'});
    const db=(path:string,data?:Row,prefer?:string)=>requestJson(cfg.url+'/rest/v1/'+path,{
      apikey:cfg.serviceRoleKey,Authorization:'Bearer '+cfg.serviceRoleKey,'Content-Type':'application/json',
      ...(prefer?{Prefer:prefer}:{})},data);
    const rows=async(path:string):Promise<Row[]>=>{
      const result=await db(path);
      if(!Array.isArray(result)||!result.every(record)) throw new Error('Read unavailable');
      return result;
    };
    if(!webhook) {
      const settings=(await rows('site_settings?id=eq.main&select=branding&limit=1'))[0];
      if(!record(settings?.branding)) return fail(403,'Role unavailable.');
      const directory=settings.branding.roleDirectory;
      if(directory!=null&&!record(directory)) return fail(403,'Role unavailable.');
      const tier=record(directory)?directory[actor!.uid]:undefined;
      if(tier!=null&&!['chief','sovereign','co_chief','co-chief'].includes(String(tier).trim().toLowerCase()))
        return fail(403,'Economy access required.');
    }
    let id:unknown=body.paymentId;
    let event='manual';
    if(webhook) {
      event=String(body.event);
      if(!['payment.captured','payment.failed','refund.processed','refund.failed'].includes(event))
        return reply({status:'ignored'});
      const refund=event.startsWith('refund.');
      const item=record(body.payload)?body.payload[refund?'refund':'payment']:null;
      if(!record(item)||!record(item.entity)) return fail(400,'Missing event entity.');
      id=item.entity[refund?'payment_id':'id'];
    } else if(body.action==='recent') {
      const page=Number(body.page??0);
      if(!Number.isSafeInteger(page)||page<0||page>1000) return fail(400,'Invalid page.');
      const list=await provider('payments?count=11&skip='+page*10);
      if(!record(list)||!Array.isArray(list.items)) throw new Error('Payment list unavailable');
      const payments=list.items.slice(0,10).filter((p:unknown):p is Row=>record(p)&&paymentId(p.id));
      const ids=payments.map(p=>p.id);
      const ledger=ids.length?await rows('transactions?select=razorpay_payment_id,type&razorpay_payment_id=in.('+ids.join(',')+')'):[];
      return reply({more:list.items.length>10,items:payments.map(p=>({
        id:p.id,amount:p.amount,currency:p.currency,created:p.created_at,
        status:p.status==='refunded'||p.amount_refunded||p.refund_status?'refund_review':p.status,
        recorded:ledger.some(t=>t.razorpay_payment_id===p.id&&t.type==='purchase')
      }))});
    } else if(body.action!=='inspect'&&body.action!=='recover') return fail(400,'Invalid action.');
    if(!paymentId(id)) return fail(400,'Invalid payment ID.');
    const pid=id;
    const write=webhook||body.action==='recover';
    const audit=async(status:string)=>{
      const eventId=request.headers.get('x-razorpay-event-id')||'';
      const suffix=/^[a-zA-Z0-9_-]{1,80}$/.test(eventId)?eventId:pid;
      await db('audit_logs',{
        id:webhook?'rzp_'+event+'_'+suffix+'_'+status:'rzp_admin_'+crypto.randomUUID(),
        admin_id:webhook?null:actor!.uid,action:'payment_recovery',target:'payment',target_id:pid,
        summary:'Test payment '+status,details:{event,status,source:webhook?'webhook':'admin'}
      },'resolution=ignore-duplicates,return=minimal');
    };
    const payment=await provider('payments/'+pid);
    if(!record(payment)||payment.id!==pid) throw new Error('Payment unavailable');
    const tx=(await rows('transactions?select=user_id,type,stars,amount_inr,razorpay_order_id&razorpay_payment_id=eq.'+pid+'&limit=1'))[0];
    const finish=async(status:string,stars?:number)=>{
      if(write) await audit(status);
      return reply({status,stars,recorded:!!tx||status==='credited'||status==='already_processed'});
    };
    if(event==='refund.failed') return await finish('refund_failed_review');
    if(event.startsWith('refund.')||payment.status==='refunded'||payment.amount_refunded||payment.refund_status)
      return await finish('refund_review');
    if(payment.status==='failed'||event==='payment.failed') return await finish('failed');
    if(payment.status!=='captured'||payment.captured!==true){
      if(webhook&&event==='payment.captured') throw new Error('Wait for capture');
      return await finish('pending');
    }
    const oid=payment.order_id;
    if(typeof oid!=='string'||!/^order_[a-zA-Z0-9]{1,74}$/.test(oid)) return await finish('review');
    const order=await provider('orders/'+oid);
    if(!record(order)||order.id!==oid) throw new Error('Order unavailable');
    if(order.status!=='paid'){
      if(webhook) throw new Error('Wait for order');
      return await finish('pending');
    }
    const notes=order.notes;
    if(!record(notes)||typeof notes.buyerUid!=='string'||!isValidUuid(notes.buyerUid)||
      typeof notes.packageId!=='string'||!isValidId(notes.packageId)) return await finish('review');
    const uid=notes.buyerUid;
    const pkg=(await rows('coin_packages?select=id,coins,bonus_coins,price_inr,active&id=eq.'+
      encodeURIComponent(notes.packageId)+'&limit=1'))[0];
    if(!pkg||pkg.id!==notes.packageId||pkg.active!==true) return await finish('review');
    const stars=Number(pkg.coins)+Number(pkg.bonus_coins);
    const amount=Math.round(Number(pkg.price_inr)*100);
    if(!Number.isSafeInteger(stars)||stars<=0||!Number.isSafeInteger(amount)||amount<100||
      notes.stars!==String(stars)||order.amount!==amount||order.amount_paid!==amount||
      payment.amount!==amount||order.currency!=='INR'||payment.currency!=='INR'||
      payment.amount_refunded!==0||payment.refund_status!==null) return await finish('review');
    if(tx) return await finish(tx.user_id===uid&&tx.type==='purchase'&&tx.stars===stars&&
      tx.razorpay_order_id===oid&&Math.round(Number(tx.amount_inr)*100)===amount?'already_processed':'review',stars);
    const buyer=(await rows('profiles?select=id,banned,is_disabled&id=eq.'+uid+'&limit=1'))[0];
    if(buyer?.id!==uid||buyer.banned!==false||buyer.is_disabled!==false) return await finish('review');
    if(!write) return await finish('missing',stars);
    if(!webhook&&body.confirm!==true) return fail(400,'Confirmation required.');
    // Use the same locked, unique-payment RPC as the checkout. Never increment balances here.
    const credit=await db('rpc/credit_stars',{p_user:uid,p_stars:stars,p_amount_inr:amount/100,
      p_order_id:oid,p_payment_id:pid,p_note:'Razorpay payment '+pid+' (test recovery)'});
    if(!record(credit)||!confirmedCredit(credit,uid,stars,pid)) throw new Error('Unconfirmed credit');
    return await finish(String(credit.status),stars);
  } catch {
    return fail(503,'Payment check unavailable. Recheck the ledger before retrying.');
  }
}
