import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  AppCache,
  CACHE_TTLS,
  clearAllPrivateCaches,
  getPrivateCache,
  setActivePrivateCacheUser,
} from '../cache/appCache';
import {
  computePercentile,
  getSessionPerfSnapshot,
  normalizeEndpointCategory,
  recordApiRequestMetric,
  resetSessionPerfDiagnostics,
} from './perfDiagnostics';
import { fetchApiJson } from '../api/apiClient';
import {
  PlaybackProgressCoordinator,
  buildProgressScopeId,
  normalizeProgressSnapshot,
  resolvePlaybackProgressConflict,
} from '../player/progressSync';
import {
  computePaginationRange,
  sanitizePostgrestSearchTerm,
} from '../supabase/catalogService';

const ROOT = process.cwd();

describe('Phase 4 — Cache Coalescing, Isolation & TTLs', () => {
  it('coalesces concurrent in-flight requests and increments coalesced counter', async () => {
    const cache = new AppCache(50);
    let loaderCalls = 0;

    const load = () =>
      cache.getOrLoad('economy:public_config', CACHE_TTLS.ECONOMY_CONFIG_MS, async () => {
        loaderCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        return { dailyFreeLimit: 1 };
      });

    const results = await Promise.all([load(), load(), load(), load(), load()]);
    assert.equal(loaderCalls, 1);
    assert.equal(results.length, 5);
    assert.equal(results[0].dailyFreeLimit, 1);

    const statsAfterFirstWave = cache.getStats();
    assert.equal(statsAfterFirstWave.coalesced, 4);

    // Subsequent read hits cache directly without calling loader
    const cached = await load();
    assert.equal(cached.dailyFreeLimit, 1);
    assert.equal(loaderCalls, 1);
    assert.equal(cache.getStats().hits, 1);
  });

  it('does not poison cache on loader errors and supports TTL expiry & LRU cap', async () => {
    const cache = new AppCache(10);
    await assert.rejects(() =>
      cache.getOrLoad('boom', 5_000, async () => {
        throw new Error('transient_503');
      })
    );
    assert.equal(cache.get('boom'), undefined);

    cache.set('k1', 'v1', 100, 1_000);
    assert.equal(cache.get('k1', 1_050), 'v1');
    assert.equal(cache.get('k1', 1_100), undefined);

    for (let i = 0; i < 15; i += 1) {
      cache.set(`item_${i}`, i, 60_000, 2_000);
    }
    assert.equal(cache.getStats().size, 10);
    assert.equal(cache.get('item_0', 2_000), undefined);
    assert.equal(cache.get('item_14', 2_000), 14);
  });

  it('strictly isolates user-scoped private caches and wipes on account switch', () => {
    clearAllPrivateCaches();
    setActivePrivateCacheUser('user-a');
    getPrivateCache('user-a').set('studio:summary', { totalStories: 3 }, 60_000);
    assert.equal(getPrivateCache('user-a').get<{ totalStories: number }>('studio:summary')?.totalStories, 3);

    setActivePrivateCacheUser('user-b');
    assert.equal(getPrivateCache('user-a').get('studio:summary'), undefined);
    assert.equal(getPrivateCache('user-b').get('studio:summary'), undefined);
    clearAllPrivateCaches();
  });
});

describe('Phase 4 — Session Diagnostics Privacy, Bounds & Percentiles', () => {
  it('strips origins, tokens, query strings, UUIDs, and long numeric IDs', () => {
    assert.equal(
      normalizeEndpointCategory(
        'https://media.example.com/api/media/550e8400-e29b-41d4-a716-446655440000/stream?token=secret123&sig=abc#frag'
      ),
      '/api/media/:id/stream'
    );
    assert.equal(
      normalizeEndpointCategory('/api/stories/123456/episodes?email=a@b.com'),
      '/api/stories/:num/episodes'
    );
    assert.equal(normalizeEndpointCategory(''), 'unknown');
  });

  it('caps recent sample window at 40 entries and calculates percentiles accurately', () => {
    resetSessionPerfDiagnostics();
    for (let i = 1; i <= 60; i += 1) {
      recordApiRequestMetric({
        path: `/api/test/${i}?token=never_store`,
        method: 'GET',
        status: i % 10 === 0 ? 500 : 200,
        ok: i % 10 !== 0,
        durationMs: i * 10,
      });
    }
    const snap = getSessionPerfSnapshot();
    assert.equal(snap.totalRequests, 60);
    assert.equal(snap.succeeded, 54);
    assert.equal(snap.failed, 6);
    assert.equal(snap.recentSamples.length, 40);
    assert.equal(snap.p95LatencyMs, 570);
    assert.equal(
      JSON.stringify(snap).includes('never_store'),
      false,
      'diagnostics snapshot must never retain query strings or tokens'
    );
    assert.equal(computePercentile([10, 20, 30, 40, 50], 50), 30);
    assert.equal(computePercentile([], 95), 0);
  });

  it('aborts hanging GET requests with request_timeout and records metric', async () => {
    resetSessionPerfDiagnostics();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        });
      })) as typeof fetch;

    try {
      const result = await fetchApiJson('/api/coins/wallet?foo=bar', {
        method: 'GET',
        timeoutMs: 25,
      });
      assert.equal(result.ok, false);
      assert.equal(result.unreachable, true);
      assert.equal(result.code, 'request_timeout');

      const snap = getSessionPerfSnapshot();
      assert.equal(snap.totalRequests, 1);
      assert.equal(snap.timedOut, 1);
      assert.equal(snap.recentSamples[0].endpoint, '/api/coins/wallet');
      assert.equal(JSON.stringify(snap).includes('foo=bar'), false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('Phase 4 — Playback Progress Sync Controlled-Clock Simulation', () => {
  it('cuts 10-minute playback cloud writes by >80% vs naive 5s syncing and preserves flush events', () => {
    const coordinator = new PlaybackProgressCoordinator();
    const scopeId = buildProgressScopeId('listener-1');
    coordinator.setScope(scopeId);

    let localSaves = 0;
    let cloudWrites = 0;
    let naive5sWrites = 0;

    // 10 minutes = 600s sampled every 1 second
    for (let t = 0; t <= 600; t += 1) {
      if (t % 5 === 0) naive5sWrites += 1;
      const snap = normalizeProgressSnapshot({
        scopeId,
        storyId: 's1',
        episodeId: 'e1',
        episodeNumber: 1,
        positionSec: t,
        durationSec: 900,
        completed: false,
        updatedAt: 1_000_000 + t * 1000,
      });
      const dec = coordinator.evaluate(snap, 'tick', 1_000_000 + t * 1000);
      if (dec.saveLocal) localSaves += 1;
      if (dec.syncCloud) cloudWrites += 1;
    }

    assert.ok(cloudWrites <= 22, `expected <= 22 cloud writes in 10 min, got ${cloudWrites}`);
    assert.ok(
      cloudWrites / naive5sWrites < 0.2,
      `expected >80% reduction (${cloudWrites} vs ${naive5sWrites})`
    );
    assert.ok(localSaves >= 115 && localSaves <= 125);

    // Idle duplicate position produces zero writes
    const idleSnap = normalizeProgressSnapshot({
      scopeId,
      storyId: 's1',
      episodeId: 'e1',
      episodeNumber: 1,
      positionSec: 600,
      durationSec: 900,
      updatedAt: 1_610_000,
    });
    const idleDec = coordinator.evaluate(idleSnap, 'tick', 1_610_000);
    assert.equal(idleDec.saveLocal, false);
    assert.equal(idleDec.syncCloud, false);

    // Explicit flush reasons bypass 30s throttle immediately
    for (const [offset, reason] of [
      [1, 'pause'],
      [2, 'visibility_hidden'],
      [3, 'pagehide'],
      [4, 'completed'],
    ] as const) {
      const flushSnap = normalizeProgressSnapshot({
        scopeId,
        storyId: 's1',
        episodeId: 'e1',
        episodeNumber: 1,
        positionSec: 600 + offset,
        durationSec: 900,
        completed: reason === 'completed',
        updatedAt: 1_620_000 + offset * 100,
      });
      const dec = coordinator.evaluate(flushSnap, reason, 1_620_000 + offset * 100);
      assert.equal(dec.syncCloud, true, `${reason} must flush to cloud immediately`);
    }

    console.info(
      `[phase4-bench] playback-10min: cloudWrites=${cloudWrites} vs naive5s=${naive5sWrites} (${Math.round(
        (1 - cloudWrites / naive5sWrites) * 100
      )}% reduction), localSaves=${localSaves}`
    );
  });

  it('respects intentional rewind (newer timestamp wins) and isolates accounts', () => {
    const remote = normalizeProgressSnapshot({
      scopeId: 'user:alice',
      storyId: 's1',
      episodeId: 'e1',
      episodeNumber: 1,
      positionSec: 420,
      durationSec: 600,
      updatedAt: 1_000,
    });
    const rewoundLocal = normalizeProgressSnapshot({
      scopeId: 'user:alice',
      storyId: 's1',
      episodeId: 'e1',
      episodeNumber: 1,
      positionSec: 90,
      durationSec: 600,
      updatedAt: 2_000,
    });
    const res = resolvePlaybackProgressConflict(rewoundLocal, remote);
    assert.equal(res.winner.positionSec, 90);
    assert.equal(res.source, 'local');

    const otherAccount = normalizeProgressSnapshot({
      scopeId: 'user:bob',
      storyId: 's1',
      episodeId: 'e1',
      episodeNumber: 1,
      positionSec: 500,
      durationSec: 600,
      updatedAt: 9_999,
    });
    const isolated = resolvePlaybackProgressConflict(otherAccount, remote);
    assert.equal(isolated.source, 'remote');
    assert.equal(isolated.reason, 'account_mismatch_keep_remote');
  });
});

describe('Phase 4 — Search Sanitization, Pagination & Regressions', () => {
  it('sanitizes English/Hindi search terms against PostgREST filter injection and bounds pagination', () => {
    assert.equal(sanitizePostgrestSearchTerm('  महाभारत  '), 'महाभारत');
    assert.equal(sanitizePostgrestSearchTerm('ram,or(is_deleted.eq.true)%_*\\'), 'ram or is deleted.eq.true');
    assert.deepEqual(computePaginationRange(1, 20), { from: 0, to: 19, page: 1, pageSize: 20 });
    assert.deepEqual(computePaginationRange(5, 25), { from: 100, to: 124, page: 5, pageSize: 25 });
    assert.deepEqual(computePaginationRange(0, 999), { from: 0, to: 49, page: 1, pageSize: 50 });
  });

  it('preserves Phase 3.7.2 durationProbe fix (no crossOrigin = anonymous) and zero client select(*)', () => {
    const durationProbeSrc = fs.readFileSync(
      path.join(ROOT, 'src/services/media/durationProbe.ts'),
      'utf8'
    );
    assert.equal(
      /crossOrigin\s*=\s*['"]anonymous['"]/i.test(durationProbeSrc),
      false,
      'Phase 3.7.2 regression: durationProbe.ts must NOT assign crossOrigin = anonymous'
    );

    const auditedClientFiles = [
      'src/services/coins/coinService.ts',
      'src/services/supabase/authService.ts',
      'src/services/supabase/studioService.ts',
      'src/services/supabase/adminCmsService.ts',
      'src/services/supabase/adminService.ts',
      'src/services/supabase/catalogService.ts',
    ];
    for (const rel of auditedClientFiles) {
      const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      const liveMatches = content.match(/\.select\(\s*['"]\*['"]\s*\)/g) ?? [];
      assert.equal(liveMatches.length, 0, `${rel} must not contain .select('*')`);
    }
  });
});
