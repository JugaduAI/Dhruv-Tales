import assert from 'node:assert/strict';
import test from 'node:test';
import type {CoinTransaction} from '../../types';
import {matchingPurchase,confirmWithRetry} from './confirmation';

test('wallet recovery requires the exact purchase, owner and Star amount',()=>{
  const tx={uid:'a',id:'rzp_pay_123',type:'purchase',amount:50,note:'pay_12'} as CoinTransaction;
  assert.ok(matchingPurchase(tx,'a','pay_123',50));
  assert.equal(matchingPurchase(tx,'a','pay_12',50),false);
  assert.equal(matchingPurchase(tx,'b','pay_123',50),false);
  assert.equal(matchingPurchase(tx,'a','pay_123',99),false);
  assert.equal(matchingPurchase({...tx,type:'bonus'},'a','pay_123',50),false);
});
test('confirmation retries recover and stop at three calls or any terminal response',async()=>{
  for(const [sequence,expected] of [[[503,200],2],[[0,504,200],3],[[503,503,503,200],3],
    [[400,200],1],[[401,200],1],[[200,200],1]] as const) {
    let calls=0;
    const delays:number[]=[];
    const result=await confirmWithRetry(async()=>{
      const status=sequence[calls++];
      return {status,unreachable:status===0};
    },async ms=>{delays.push(ms);});
    assert.equal(calls,expected);
    assert.equal(result.status,sequence[expected-1]);
    assert.deepEqual(delays,[1000,2500].slice(0,expected-1));
  }
});
