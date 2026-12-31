import test from 'node:test';
import assert from 'node:assert/strict';
import { SerializedProgressWriter } from './progressWriteQueue';
import { buildProgressScopeId, mergeHydratedHistoryWithPending, type PlaybackProgressSnapshot as Snap } from './progressSync';
import { buildListeningHistoryPayload } from '../supabase/activityPersistence';

const uid = '11111111-1111-4111-8111-111111111111';
const scopeId = buildProgressScopeId(uid);
function snap(positionSec: number, updatedAt: number, episodeId = 'ep'): Snap {
  return { scopeId, episodeId, storyId: 'story', episodeNumber: 1, positionSec, durationSec: 18,
    completed: positionSec === 18, updatedAt, snapshotId: episodeId + '-' + updatedAt };
}
function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}
function setup(initial: Snap[], existing: Snap[] = []) {
  const db = new Map(existing.map(s => [s.episodeId, s]));
  const state = { pending: initial, reads: 0, calls: 0, active: 0, peak: 0, failed: false,
    beforeRead: null as Promise<void> | null, beforeWrite: null as Promise<void> | null };
  const writer = new SerializedProgressWriter({
    pendingStore: { read: () => structuredClone(state.pending), write: (_, items) => { state.pending = items; } },
    readRemote: async (user, ids) => {
      assert.equal(user, uid);
      state.reads++;
      if (state.beforeRead) await state.beforeRead;
      if (state.failed) throw new Error('offline');
      return [...db.values()].filter(s => ids.includes(s.episodeId));
    },
    persist: async (user, s) => {
      const payload = buildListeningHistoryPayload(user, s);
      state.calls++;
      state.peak = Math.max(state.peak, ++state.active);
      if (state.beforeWrite && s.episodeId !== 'live') await state.beforeWrite;
      db.set(s.episodeId, { ...s, completed: payload.completed, positionSec: payload.position_sec });
      state.active--;
    },
  });
  return { db, state, writer, flush: () => writer.flushPending(scopeId, uid),
    live: (snapshot: Snap) => writer.enqueue({ userId: uid, source: 'live', snapshot }) };
}
for (const [old, latest] of [[7, 18], [18, 6]]) {
  test('fresh writer preserves remote ' + latest + ' against stale ' + old, async () => {
    const remote = snap(latest, 200);
    const h = setup([snap(old, 100)], [remote]);
    const ui = mergeHydratedHistoryWithPending(scopeId, [{ ...remote, userId: uid, id: 'id' }], h.state.pending);
    assert.equal(ui[0].positionSec, latest);
    await h.flush();
    assert.deepEqual(h.db.get('ep'), remote);
    assert.equal(h.state.calls, 0);
    assert.equal(h.state.pending.length, 0);
  });
}
test('newer offline completion wins', async () => {
  const h = setup([snap(18, 200)], [snap(7, 100)]);
  await h.flush();
  assert.equal(h.db.get('ep')?.completed, true);
  assert.equal(h.state.pending.length, 0);
});
test('in-flight completion and simultaneous reconnect dispatch once', async () => {
  const h = setup([]), g = gate();
  h.state.beforeWrite = g.promise;
  const live = h.live(snap(18, 200));
  assert.equal(h.state.reads, 0);
  const flush = h.flush();
  await Promise.resolve();
  g.release();
  await Promise.all([live, flush]);
  assert.equal(h.state.calls, 1);
  assert.equal(h.state.pending.length, 0);
});
test('50 pending episodes share four slots and one read', async () => {
  const h = setup(Array.from({ length: 50 }, (_, i) => snap(7, 100, String(i))));
  const g = gate();
  h.state.beforeWrite = g.promise;
  const job = h.flush();
  await Promise.resolve();
  assert.equal(h.state.active, 4);
  g.release();
  await job;
  assert.equal(h.state.peak, 4);
  assert.equal(h.state.reads, 1);
  assert.equal(h.db.size, 50);
  assert.equal(h.state.pending.length, 0);
});
test('live episode bypasses blocked offline slots', async () => {
  const h = setup(Array.from({ length: 5 }, (_, i) => snap(7, 100, String(i))));
  const g = gate();
  h.state.beforeWrite = g.promise;
  const job = h.flush();
  await Promise.resolve();
  await h.live(snap(6, 300, 'live'));
  assert.equal(h.db.get('live')?.positionSec, 6);
  g.release();
  await job;
});
test('reconnect during hydration waits for authoritative lookup', async () => {
  const h = setup([snap(7, 100)], [snap(18, 200)]), g = gate();
  h.state.beforeRead = g.promise;
  const jobs = [h.flush(), h.flush()];
  assert.equal(h.state.calls, 0);
  g.release();
  await Promise.all(jobs);
  assert.equal(h.state.reads, 1);
  assert.equal(h.state.calls, 0);
});
test('failed lookup preserves pending until confirmed absence', async () => {
  const h = setup([snap(7, 100)]);
  h.state.failed = true;
  await h.flush();
  assert.equal(h.state.pending.length, 1);
  assert.equal(h.state.calls, 0);
  h.state.failed = false;
  await h.flush();
  assert.equal(h.db.get('ep')?.positionSec, 7);
});
test('pending replacement during lookup survives stale cleanup', async () => {
  const h = setup([snap(7, 100)], [snap(18, 200)]), g = gate();
  h.state.beforeRead = g.promise;
  const job = h.flush();
  h.state.pending = [snap(6, 300)];
  g.release();
  await job;
  assert.deepEqual(h.state.pending, [snap(6, 300)]);
  assert.equal(h.state.calls, 0);
});
test('account change while reading prevents dispatch', async () => {
  const h = setup([snap(7, 100)]), g = gate();
  h.state.beforeRead = g.promise;
  const job = h.flush();
  h.writer.invalidateScope(scopeId);
  g.release();
  await job;
  assert.equal(h.state.calls, 0);
  assert.equal(h.state.pending.length, 1);
});
