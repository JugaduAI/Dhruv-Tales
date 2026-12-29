import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AppCache,
  CACHE_TTLS,
  clearAllPrivateCaches,
  clearPrivateCacheForUser,
  getPrivateCache,
  setActivePrivateCacheUser,
} from './appCache.ts';

test('AppCache TTL presets match Phase 2 specification', () => {
  assert.equal(CACHE_TTLS.CATEGORIES_MS, 30 * 60 * 1000);
  assert.equal(CACHE_TTLS.CREATOR_META_MS, 10 * 60 * 1000);
  assert.equal(CACHE_TTLS.STORY_META_MS, 7 * 60 * 1000);
  assert.equal(CACHE_TTLS.HOMEPAGE_MS, 5 * 60 * 1000);
  assert.equal(CACHE_TTLS.EPISODE_META_MS, 5 * 60 * 1000);
  assert.equal(CACHE_TTLS.SEARCH_MS, 90 * 1000);
});

test('AppCache stores, expires, and evicts oldest entries when bounded size is reached', () => {
  const cache = new AppCache(10);
  const t0 = 1_000_000;

  for (let i = 0; i < 12; i++) {
    cache.set(`k${i}`, i, 60_000, t0);
  }
  assert.equal(cache.getStats().size, 10);
  assert.equal(cache.get('k0', t0), undefined);
  assert.equal(cache.get('k1', t0), undefined);
  assert.equal(cache.get('k11', t0), 11);

  // Expiry check
  assert.equal(cache.get('k11', t0 + 60_001), undefined);
});

test('AppCache deduplicates concurrent in-flight requests and supports prefix invalidation', async () => {
  const cache = new AppCache(20);
  let calls = 0;
  const loader = async () => {
    calls += 1;
    await new Promise((r) => setTimeout(r, 15));
    return { count: calls };
  };

  const [a, b, c] = await Promise.all([
    cache.getOrLoad('catalog:search:a', 60_000, loader),
    cache.getOrLoad('catalog:search:a', 60_000, loader),
    cache.getOrLoad('catalog:search:a', 60_000, loader),
  ]);

  assert.equal(calls, 1);
  assert.deepEqual(a, { count: 1 });
  assert.deepEqual(b, { count: 1 });
  assert.deepEqual(c, { count: 1 });

  cache.set('catalog:search:b', { ok: true }, 60_000);
  cache.set('catalog:story:1', { ok: true }, 60_000);
  const removed = cache.invalidatePrefix('catalog:search:');
  assert.equal(removed, 2);
  assert.equal(cache.get('catalog:search:a'), undefined);
  assert.deepEqual(cache.get('catalog:story:1'), { ok: true });
});

test('Private user cache isolates accounts and clears previous user on switch/logout', () => {
  clearAllPrivateCaches();
  setActivePrivateCacheUser('user-a');
  const cacheA = getPrivateCache('user-a');
  cacheA.set('recent:view', 'story-1', 60_000);
  assert.equal(getPrivateCache('user-a').get('recent:view'), 'story-1');
  assert.equal(getPrivateCache('user-b').get('recent:view'), undefined);

  // Switching active user clears user-a private cache automatically
  setActivePrivateCacheUser('user-b');
  assert.equal(getPrivateCache('user-a').get('recent:view'), undefined);

  clearPrivateCacheForUser('user-b');
  clearAllPrivateCaches();
});
