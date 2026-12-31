import assert from 'node:assert/strict';
import test from 'node:test';
import {verifyRazorpayOrderMatchesPackage as verify} from './razorpayCore.js';

const env = {RAZORPAY_KEY_ID:'rzp_test_example', RAZORPAY_KEY_SECRET:'local-test-only'};
const params = {orderId:'order_test01', paymentId:'pay_test01', expectedPackageId:'starter',
  expectedAmountPaise:4900, expectedUid:'viewer', expectedStars:50};
const order = {id:params.orderId, amount:4900, currency:'INR', status:'paid', amount_paid:4900,
  notes:{packageId:'starter',buyerUid:'viewer',stars:'50'}};
const payment = {id:params.paymentId, order_id:order.id, amount:4900, currency:'INR',
  status:'captured', captured:true, amount_refunded:0, refund_status:null};
const mock = (o={},p={}):typeof fetch => async url => Response.json(
  String(url).includes('/orders/') ? {...order,...o} : {...payment,...p});
test('confirmed order and matching captured payment are accepted',async()=>{
  await verify(params,env,mock());
});
test('unavailable provider and malformed responses cannot confirm payment',async()=>{
  for(const response of [async()=>new Response('',{status:503}),async()=>new Response('{'),
    async()=>{throw new Error('offline');},async()=>Response.json({})]) {
    await assert.rejects(verify(params,env,response));
  }
});
test('order must match buyer, package, Stars, currency and full price',async()=>{
  for(const o of [{notes:{}},{notes:{...order.notes,buyerUid:'other'}},{amount:5100},
    {notes:{...order.notes,stars:'100'}},{currency:'USD'},{amount_paid:0},{status:'attempted'},{id:'different'}])
    await assert.rejects(verify(params,env,mock(o)));
});
test('uncaptured, mismatched or refunded payments cannot confirm credit',async()=>{
  for(const p of [{order_id:'different'},{id:'different'},{currency:'USD'},{amount:100},
    {captured:false},{status:'authorized'},{amount_refunded:1},{refund_status:'partial'}])
    await assert.rejects(verify(params,env,mock({},p)));
});
