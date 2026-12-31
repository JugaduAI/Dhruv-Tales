import test from 'node:test';
import assert from 'node:assert/strict';
import { ActionGate, RequestScope } from './requestScope';
import { AppCache } from '../services/cache/appCache';
import { batchStories } from '../services/cache/batchStories';
import { containsDiagnostic } from '../../api/_lib/publicDiagnostics';
import type { Story } from '../types';

const rows = (ids: string[]) => ids.map(id => ({id, visibility:'published'} as Story));
test('one synchronous entry per action until release', () => {
  const gate = new ActionGate();
  assert.equal(Array.from({length:20},()=>gate.enter()).filter(Boolean).length,1);
  assert.ok(gate.enter('other'));
  gate.leave();
  assert.ok(gate.enter());
});
test('stale responses and unmounted scopes cannot commit', () => {
  const scope = new RequestScope();
  const old = scope.begin(), latest = scope.begin();
  assert.ok(latest() && !old());
  scope.invalidate();
  assert.ok(!latest());
});
test('recognizes provider details while allowing ordinary feedback', () => {
  for(const msg of ['Bearer dummy','https://example.org','SQLSTATE 42501','PGRST100']) assert.ok(containsDiagnostic(msg));
  assert.equal(containsDiagnostic('Choose an episode.'),false);
});
test('ten identical concurrent batches share one load', async () => {
  const cache = new AppCache();
  let calls=0;
  const results=await Promise.all(Array.from({length:10},()=>batchStories(['a','b','c'],async ids=>{calls++;return rows(ids)},false,cache)));
  assert.equal(calls,1);
  for(const r of results) assert.deepEqual(r,rows(['a','b','c']));
});
test('partial overlap preserves order and skips duplicates',async()=>{
  const seen:string[]=[], cache=new AppCache();
  const load=async(ids:string[])=>{seen.push(...ids);return rows(ids.reverse())};
  const result=await Promise.all([batchStories(['a','b','a'],load,false,cache),batchStories(['b','c'],load,false,cache)]);
  assert.deepEqual(seen,['a','b','c']);
  assert.deepEqual(result,[rows(['a','b']),rows(['b','c'])]);
});
test('limits batch size',async()=>{
  const sizes:number[]=[];
  await batchStories(Array.from({length:51},(_,i)=>String(i)),async ids=>{sizes.push(ids.length);return rows(ids)},false,new AppCache());
  assert.deepEqual(sizes,[25,25,1]);
});
test('unavailable or draft rows do not stick', async()=>{
  const cache=new AppCache();
  assert.deepEqual(await batchStories(['a','b'],async()=>[{id:'a',visibility:'draft'} as Story],false,cache),[]);
  assert.deepEqual(await batchStories(['a','b'],async ids=>rows(ids),false,cache),rows(['a','b']));
});
test('late batch cannot repopulate invalidated entry',async()=>{
  const cache=new AppCache();
  const pending=batchStories(['a'],async ids=>rows(ids),false,cache);
  cache.invalidate('catalog:story:a');
  await pending;
  assert.equal(cache.get('catalog:story:a'),undefined);
});
