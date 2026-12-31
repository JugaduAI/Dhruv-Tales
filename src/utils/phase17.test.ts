import test from 'node:test';
import assert from 'node:assert/strict';
import { availableHistory } from './availableHistory';
import { episodeTimeLabel } from '../services/media/durationHelper';
import { isCheckingOut, withCheckout } from '../services/payments/checkoutScope';
import { recordApiRequestMetric, recordWalletRead, getSessionPerfSnapshot, resetSessionPerfDiagnostics } from '../services/diagnostics/perfDiagnostics';
import type { Episode } from '../types';

test('Library filters drafts, missing and unrelated episode references without deleting history',()=>{
  const rows=['a','b','c','d'].map(id=>({storyId:id,episodeId:id}));
  const actual=availableHistory(rows,[{id:'a',visibility:'published'},{id:'b',visibility:'published'},
    {id:'c',visibility:'draft'},{id:'d',visibility:'published'}],
    [{id:'a',storyId:'a'},{id:'b',storyId:'b'},{id:'c',storyId:'c'},{id:'d',storyId:'a'}]);
  assert.deepEqual(actual,rows.slice(0,2));
  assert.equal(rows.length,4);
  assert.deepEqual(availableHistory(rows,[],[]),[]);
});
test('QA media shows each duration, merges equal durations and preserves unknown',()=>{
  const ep={audioRef:{id:'a'},videoMediaRef:{id:'v'},audioDurationSec:18,videoDurationSec:24} as Episode;
  assert.equal(episodeTimeLabel(ep,String,'en'),'Audio 18 · Video 24');
  assert.equal(episodeTimeLabel({...ep,videoDurationSec:18},String,'en'),'18');
  assert.equal(episodeTimeLabel({...ep,videoDurationSec:undefined,videoDurationState:'unknown'},String,'hi'),'ऑडियो 18 · वीडियो —');
});
test('checkout takes priority over lifecycle reads and isolates accounts',async()=>{
  let reads=0, pending=true;
  const refresh=()=>{if(pending&&!isCheckingOut('a')) reads++};
  await withCheckout('a',async()=>{
    for(let i=0;i<10;i++) refresh();
    assert.ok(!isCheckingOut('b'));
    await assert.rejects(withCheckout('a',async()=>0,refresh));
    pending=false;
  },refresh);
  assert.equal(reads,0);
  assert.ok(!isCheckingOut('a'));
});
test('uncertain callback permits recovery and releases lock',async()=>{
  let checks=0;
  await assert.rejects(withCheckout('a',async()=>{throw Error('unknown')},()=>checks++));
  assert.equal(checks,1);
  assert.ok(!isCheckingOut('a'));
});
test('stalled checkout permits recovery without opening another checkout',async()=>{
  let resume!:()=>void;
  const recovery=new Promise<void>(resolve=>{resume=resolve});
  await withCheckout('a',async()=>{
    await recovery;
    assert.equal(isCheckingOut('a'),false);
    await assert.rejects(withCheckout('a',async()=>0,()=>{}));
  },resume,1);
});
test('diagnostics separate caller abort, timeout, transport and HTTP without query details',()=>{
  resetSessionPerfDiagnostics();
  for(const extra of [{cancelled:true},{timedOut:true},{},{status:503}])
    recordApiRequestMetric({path:'/api/storage/playback-url?private=hidden',durationMs:1,status:0,ok:false,unreachable:true,...extra});
  recordWalletRead('wallet_open');recordWalletRead('private=hidden');
  const snapshot=getSessionPerfSnapshot();
  assert.deepEqual(snapshot.playbackOutcomes,{cancelled:1,timeout:1,transport:1,'HTTP 503':1});
  assert.deepEqual(snapshot.walletReads,{wallet_open:1});
  assert.equal(snapshot.unreachable,1);
  assert.ok(!JSON.stringify(snapshot).includes('hidden'));
  resetSessionPerfDiagnostics();
  assert.deepEqual(getSessionPerfSnapshot().playbackOutcomes,{});
});
