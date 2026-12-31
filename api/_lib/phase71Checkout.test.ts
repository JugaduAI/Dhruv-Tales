import test from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {runInNewContext} from 'node:vm';

test('same-order failure then success, duplicate events, dismissal and safe confirmation recheck', async()=>{
  const out=await build({entryPoints:['src/services/payments/razorpayClient.ts'],bundle:true,
    write:false,format:'cjs',platform:'node',logLevel:'silent',plugins:[{name:'fixture',setup(b){
      b.onResolve({filter:/apiClient$/},()=>({path:'fixture',namespace:'test'}));
      b.onLoad({filter:/.*/,namespace:'test'},()=>({contents:'export const fetchApiJson=globalThis.request'}));
    }}]});
  const mod={exports:{}};
  let orders=0,opens=0,mode='retry',paid=false;
  const posts:string[]=[];
  const user={id:'qa'},pkg={id:'starter',name:'Starter',coins:50,bonusCoins:0,priceInr:49};
  class Checkout {
    fail!:()=>void;
    constructor(readonly options:any){}
    on(_:string,fn:()=>void){this.fail=fn;}
    open(){
      opens++;
      if(mode==='cancel') return this.options.modal.ondismiss();
      this.fail();
      if(mode==='failed') return this.options.modal.ondismiss();
      const callback={razorpay_order_id:'order_qa',razorpay_payment_id:'pay_qa',razorpay_signature:'fixture'};
      this.options.handler(callback);
      this.options.handler(callback);
      this.options.modal.ondismiss();
    }
  }
  const request=async(path:string,init:{body:string})=>{
    if(path==='/api/create-order'){
      orders++;
      return {ok:true,status:200,data:{order_id:'order_qa',key_id:'test',amount:4900,currency:'INR'}};
    }
    assert.equal(path,'/api/verify-payment');
    posts.push(init.body);
    if(!paid)return {ok:false,status:503};
    return {ok:true,status:200,data:{verified:true,credited:true,order_id:'order_qa',
      payment_id:'pay_qa',wallet:{uid:'qa',balance:50}}};
  };
  runInNewContext(out.outputFiles[0].text,{module:mod,exports:mod.exports,window:{Razorpay:Checkout},
    request,setTimeout:(fn:()=>void)=>fn()});
  const client=mod.exports as {runRazorpayCheckout:(user:unknown,pkg:unknown,prefill:undefined,check:boolean)=>Promise<{ok:boolean;cancelled?:boolean}>;hasPendingCheckout:(uid:string,pkg:string)=>boolean};
  const start=(uid='qa',check=false)=>client.runRazorpayCheckout({id:uid} as any,pkg as any,undefined,check);
  const first=start();
  assert.equal((await start()).ok,false);
  assert.equal((await first).ok,false);
  assert.equal(client.hasPendingCheckout('qa','starter'),true);
  assert.equal(client.hasPendingCheckout('other','starter'),false);
  assert.equal((await start('other',true)).ok,false);
  assert.equal(posts.length,3);
  paid=true;
  assert.equal((await start('qa',true)).ok,true);
  assert.equal(client.hasPendingCheckout('qa','starter'),false);
  assert.equal((await start('qa',true)).ok,false);
  assert.equal(orders,1);
  assert.equal(opens,1);
  assert.equal(posts.length,4);
  assert.equal(new Set(posts).size,1);
  mode='failed';
  assert.equal((await start()).ok,false);
  mode='cancel';
  assert.equal((await start()).cancelled,true);
  assert.equal(posts.length,4);
});
