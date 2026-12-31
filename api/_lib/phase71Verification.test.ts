import test from 'node:test';
import assert from 'node:assert/strict';
import {verifyRazorpayOrderMatchesPackage as verify} from './razorpayCore.js';
const env={RAZORPAY_KEY_ID:'rzp_test_local',RAZORPAY_KEY_SECRET:'fixture-only'};
const args={orderId:'order_fixture',paymentId:'pay_fixture',expectedAmountPaise:4900,
  expectedUid:'qa',expectedPackageId:'starter',expectedStars:50};
const order={id:args.orderId,amount:4900,currency:'INR',amount_paid:4900,status:'paid',
  notes:{buyerUid:'qa',packageId:'starter',stars:'50'}};
const payment={id:args.paymentId,order_id:args.orderId,status:'captured',captured:true,
  amount:4900,currency:'INR',amount_refunded:0,refund_status:null};
test('both provider reads work on the January 2026 Worker redirect contract',async()=>{
  const calls:string[]=[];
  await verify(args,env,async(url,init)=>{
    if(init?.redirect==='error') throw new TypeError('Unsupported redirect mode');
    assert.equal(init?.redirect,'manual');
    calls.push(String(url));
    return Response.json(calls.length===1?order:payment);
  });
  assert.deepEqual(calls,['https://api.razorpay.com/v1/orders/order_fixture',
    'https://api.razorpay.com/v1/payments/pay_fixture']);
});
test('provider redirects never forward credentials or confirm a purchase',async()=>{
  for(const at of [1,2]){
    let n=0;
    await assert.rejects(verify(args,env,async(_url,init)=>{
      n++;
      assert.equal(init?.redirect,'manual');
      return n===at?Response.redirect('https://example.invalid/',302):Response.json(order);
    }),{status:503});
    assert.equal(n,at);
  }
});
