import test from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { useStudioPage, useStudioSearch } from './useStudioPage';
import { invalidateStudio, studioRead, pageBounds, editSet } from '../services/studio/studioPages';
import type { Episode } from '../types';

// Null-rendering component. React runs the real hooks, effects and cleanup without a browser.
test('scope change drops stale pages, pending searches and late results', async (t) => {
  const noop = () => {};
  const win = { HTMLIFrameElement: class {}, addEventListener: noop, removeEventListener: noop };
  const doc = { nodeType: 9, addEventListener: noop, removeEventListener: noop, defaultView: win };
  for (const [key, value] of Object.entries({window:win, document:doc, IS_REACT_ACT_ENVIRONMENT:true})) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, {configurable:true, value});
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const host = {nodeType:1, tagName:'DIV', ownerDocument:doc, addEventListener:noop, removeEventListener:noop};
  const root = createRoot(host as unknown as HTMLElement);
  let nav!: ReturnType<typeof useStudioSearch>;
  let release!: (value:string) => void;
  const delayed = new Promise<string>(resolve => { release = resolve; });
  const reads: string[] = [];
  let visible: string | undefined;
  function Probe({scope}: {scope:string}) {
    nav = useStudioSearch(scope);
    const key = [scope, nav.page, nav.query].join('/');
    visible = useStudioPage(key, async () => {
      reads.push(key);
      return key === 'A/2/राम' ? delayed : key;
    }).data;
    return null;
  }
  const show = (scope:string) => act(async () => root.render(createElement(Probe,{scope})));
  const settle = () => act(async () => new Promise<void>(resolve => setTimeout(resolve, 370)));
  try {
    await show('A');
    await act(async () => nav.setText('राम'));
    await settle();
    await act(async () => nav.setPage(2));
    await act(async () => nav.setText('pending'));
    await show('B');
    await act(async () => release('stale'));
    await settle();
    assert.deepEqual(reads, ['A/0/', 'A/0/राम', 'A/2/राम', 'B/0/']);
    assert.equal(visible, 'B/0/');
    assert.equal(nav.text, '');
    await act(async () => nav.setPage(1));
    await act(async () => nav.setText('Signal'));
    await settle();
    assert.equal(visible, 'B/0/Signal');
  } finally {
    await act(async () => root.unmount());
  }
});

test('late invalidated read cannot replace fresh data or another creator cache', async () => {
  const key = ['analytics', 'qa', 0];
  let release!: (value:string) => void;
  const slow = new Promise<string>(resolve => { release = resolve; });
  const pending = studioRead('qa-a', key, () => slow);
  await studioRead('qa-b', key, async () => 'B');
  invalidateStudio('qa-a');
  await studioRead('qa-a', key, async () => 'fresh');
  release('old');
  await pending;
  assert.equal(await studioRead('qa-a', key, async () => 'miss'), 'fresh');
  assert.equal(await studioRead('qa-b', key, async () => 'miss'), 'B');
});

test('episode edit set handles exact and partial page boundaries without losing the last episode', async () => {
  for (const size of [0, 1, 49, 50, 51, 99, 100, 101]) {
    const rows = Array.from({length:size}, (_, i) => ({id:String(i)} as Episode));
    let calls = 0;
    const result = await editSet(async page => {
      calls++;
      const [start, extra] = pageBounds(page);
      const batch = rows.slice(start, extra + 1);
      return {items:batch.slice(0,50), more:batch.length > 50};
    });
    assert.deepEqual(result, rows);
    assert.equal(calls, Math.max(1, Math.ceil(size / 50)));
  }
});
