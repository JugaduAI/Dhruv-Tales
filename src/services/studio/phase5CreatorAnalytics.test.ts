import test from 'node:test';
import assert from 'node:assert/strict';
import { editSet, nextNumber, pageBounds, parseAnalytics, studioRead, invalidateStudio, titleFilter } from './studioPages';
import type {Episode} from '../../types';
import { reorderEpisodeList } from './studioAnalytics';

test('English, Hindi and episode-number search safely preserve scope',()=>{
  assert.equal(titleFilter('रामायण'), 'title.ilike.%रामायण%,title_hi.ilike.%रामायण%');
  assert.ok(titleFilter("King's Tale").includes("King's Tale"));
  assert.equal(titleFilter('%%_*,()'),'');
  assert.equal(titleFilter('850',true).split(',').length,3);
  assert.equal(titleFilter('a,b),visibility.eq.draft').split(',').length,2);
});
test('all 550 stories are accessible, including last-page searches',()=>{
  const stories=Array.from({length:550},(_,i)=>({id:i,title:i===549?'Hanuman':'Story',hi:i===549?'हनुमान':'कथा'}));
  const ids=new Set<number>();
  for(let p=0;p<11;p++){
    const [from,to]=pageBounds(p);
    for(const item of stories.slice(from,to))ids.add(item.id);
  }
  assert.equal(ids.size,550);
  for(const q of ['Hanuman','हनुमान']) {
    const term=titleFilter(q).split('%')[1];
    assert.equal(stories.find(s=>s.title.includes(term)||s.hi.includes(term))?.id,549);
  }
  assert.throws(()=>pageBounds(-1));
});
test('edit context loads all pages, preserves targets and reorders across a page boundary',async()=>{
  const episodes=Array.from({length:150},(_,i)=>({id:'ep'+(i+1),episodeNumber:i+1} as Episode));
  const all=await editSet(async p=>{
    const [from,to]=pageBounds(p);
    return {items:episodes.slice(from,to),more:to<episodes.length};
  });
  assert.equal(nextNumber(all),151);
  assert.equal(nextNumber(all.slice(1)),151);
  assert.equal(nextNumber([]),1);
  assert.equal(all.at(-1)?.id,'ep150');
  assert.equal(reorderEpisodeList(all,'ep50','down')[50].id,'ep50');
  await assert.rejects(editSet(async()=>({items:episodes,more:true})),/changed/);
});
test('analytics shape guards reject mismatched scope, malformed pages and fabricated counts',()=>{
  const empty={storyId:'s',ownerUid:'a',page:0,totalTrackedPlays:0,totalCompletions:0,incomplete:0,
    uniqueListeners:0,totalEpisodes:0,maxPlays:0,avgProgressPct:null,completionRatePct:0,episodes:[]};
  assert.equal(parseAnalytics(empty,'s','a',0).totalEpisodes,0);
  for(const delta of [{storyId:'b'},{ownerUid:'wrong'},{page:1},{totalEpisodes:1},{totalCompletions:1},{avgProgressPct:Infinity}]){
    assert.throws(()=>parseAnalytics({...empty,...delta},'s','a',0));
  }
  assert.throws(()=>parseAnalytics(null,'s','a',0));
});
test('coalescing, replayed cache hits, viewer isolation and explicit refresh',async()=>{
  let n=0;
  const read=(uid:string,story='s')=>studioRead(uid,['analytics','creator',story],async()=>++n);
  assert.deepEqual(await Promise.all([read('a'),read('a')]),[1,1]);
  assert.equal(await read('a'),1);
  assert.equal(await read('b'),2);
  assert.equal(await read('a','other'),3);
  invalidateStudio('a');
  assert.equal(await read('a'),4);
  assert.equal(await read('b'),2);
});
test('late superseded reads cannot refill invalidated cache and errors remain retryable',async()=>{
  let release!:(val:string)=>void;
  const old=studioRead('u',['story'],()=>new Promise<string>(r=>{release=r;}));
  await Promise.resolve();
  invalidateStudio('u');
  await assert.rejects(studioRead('u',['story'],async()=>{throw new Error('failed');}));
  assert.equal(await studioRead('u',['story'],async()=>'new'),'new');
  release('old');
  await old;
  assert.equal(await studioRead('u',['story'],async()=>'stale'),'new');
});
