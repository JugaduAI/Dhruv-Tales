import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Episode, MediaRef, UserProfile } from '../../types/index.js';
import {
  buildPlaybackCacheKey,
  classifyPlaybackAuthError,
  createS3PlaybackController,
  PlaybackAuthError,
  selectPrimaryPlaybackRef,
} from './S3MediaProvider.js';
import {
  classifyProviderCategory,
  MediaDiagnosticsStore,
} from './mediaDiagnostics.js';
import { handleStorageApiRequest } from '../../../api/_lib/storage/storageHandlers.js';

function makeUser(overrides: Partial<UserProfile> = {}): UserProfile {
  return {
    uid: '11111111-1111-4111-8111-111111111111',
    email: 'listener@example.com',
    displayName: 'Listener One',
    bio: '',
    preferredLanguage: 'en',
    preferredFormat: 'audio',
    role: 'listener',
    admin: false,
    isDisabled: false,
    warningCount: 0,
    banned: false,
    avatarInitials: 'LO',
    ...overrides,
  };
}

function makeEpisode(overrides: Partial<Episode> = {}): Episode {
  return {
    id: 'ep-101',
    storyId: 'story-mahabharat',
    creatorOwnerUid: 'owner-1',
    episodeNumber: 1,
    title: 'Episode 1',
    titleHi: 'एपिसोड 1',
    description: '',
    descriptionHi: '',
    durationSec: 600,
    priceCoins: 0,
    mediaRef: { provider: 's3', id: 'audio/story-mahabharat/ep-101-v1.mp3', type: 'audio' },
    audioRef: { provider: 's3', id: 'audio/story-mahabharat/ep-101-v1.mp3', type: 'audio' },
    videoMediaRef: { provider: 's3', id: 'video/story-mahabharat/ep-101-v1.mp4', type: 'video' },
    isEnding: false,
    publishedAt: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Phase 3 — Playback Authorization Deduplication, Scoping & Lifecycle', () => {
  it('deduplicates concurrent identical playback-url requests into a single network call', async () => {
    const diag = new MediaDiagnosticsStore(true);
    let fetchCalls = 0;
    const gate = deferred<any>();

    const controller = createS3PlaybackController({
      diagnostics: diag,
      nowMs: () => 1_000_000,
      resolveUrl: (u) => u,
      fetchJson: async () => {
        fetchCalls += 1;
        return gate.promise;
      },
    });

    const user = makeUser();
    const ep = makeEpisode();
    const ref: MediaRef = ep.audioRef!;

    const p1 = controller.getPlaybackUrl(ref, user, ep);
    const p2 = controller.getPlaybackUrl(ref, user, ep);
    const p3 = controller.getPlaybackUrl(ref, user, ep);

    gate.resolve({
      ok: true,
      status: 200,
      unreachable: false,
      serverNotConfigured: false,
      data: {
        ok: true,
        url: 'https://cdn.example.net/audio/story-mahabharat/ep-101-v1.mp3?md5=secret&expires=9999999999',
        expiresAt: 1_900_000,
        delivery: 'cdn_signed',
        mimeType: 'audio/mpeg',
      },
    });

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.equal(fetchCalls, 1);
    assert.equal(r1.url, r2.url);
    assert.equal(r2.url, r3.url);
    assert.equal(controller.getInFlightSize(), 0);
    assert.equal(controller.getCacheSize(), 1);

    const snap = diag.snapshot();
    assert.equal(snap.playbackUrlRequests, 1);
    assert.equal(snap.duplicateSuppressed, 2);
    assert.equal(snap.lastProviderCategory, 'cdn');
    // Privacy guard: signed URL and query tokens never enter diagnostics
    assert.ok(!JSON.stringify(snap).includes('md5=secret'));
    assert.ok(!JSON.stringify(snap).includes('cdn.example.net'));
  });

  it('never merges audio vs video, different users, different episodes, or replaced media objects', async () => {
    let fetchCalls = 0;
    const controller = createS3PlaybackController({
      nowMs: () => 1_000_000,
      resolveUrl: (u) => u,
      fetchJson: async (_path, init) => {
        fetchCalls += 1;
        const body = JSON.parse(String(init?.body ?? '{}'));
        return {
          ok: true,
          status: 200,
          unreachable: false,
          serverNotConfigured: false,
          data: {
            ok: true,
            url: `https://cdn.example.net/${body.episodeId}/${body.format}/call-${fetchCalls}`,
            expiresAt: 1_900_000,
            delivery: 'cdn_signed',
            mimeType: body.format === 'video' ? 'video/mp4' : 'audio/mpeg',
          },
        };
      },
    });

    const userA = makeUser({ uid: 'user-a' });
    const userB = makeUser({ uid: 'user-b' });
    const ep1 = makeEpisode({ id: 'ep-1' });
    const ep2 = makeEpisode({ id: 'ep-2' });
    const ep1Replaced = makeEpisode({
      id: 'ep-1',
      audioRef: { provider: 's3', id: 'audio/story-mahabharat/ep-101-v2.mp3', type: 'audio' },
    });

    const [aAudio, aVideo, bAudio, aEp2, aReplaced] = await Promise.all([
      controller.getPlaybackUrl(ep1.audioRef!, userA, ep1),
      controller.getPlaybackUrl(ep1.videoMediaRef!, userA, ep1),
      controller.getPlaybackUrl(ep1.audioRef!, userB, ep1),
      controller.getPlaybackUrl(ep2.audioRef!, userA, ep2),
      controller.getPlaybackUrl(ep1Replaced.audioRef!, userA, ep1Replaced),
    ]);

    assert.equal(fetchCalls, 5);
    assert.equal(new Set([aAudio.url, aVideo.url, bAudio.url, aEp2.url, aReplaced.url]).size, 5);

    const keyBanned = buildPlaybackCacheKey(
      ep1.audioRef!,
      makeUser({ uid: 'user-a', banned: true }),
      ep1
    );
    const keyActive = buildPlaybackCacheKey(ep1.audioRef!, userA, ep1);
    assert.notEqual(keyBanned, keyActive);
  });

  it('clears cache AND blocks stale in-flight responses after logout / account switch invalidation', async () => {
    const gate = deferred<any>();
    let calls = 0;

    const controller = createS3PlaybackController({
      nowMs: () => 1_000_000,
      resolveUrl: (u) => u,
      fetchJson: async (_path, init) => {
        calls += 1;
        if (calls === 1) {
          return gate.promise;
        }
        return {
          ok: true,
          status: 200,
          unreachable: false,
          serverNotConfigured: false,
          data: {
            ok: true,
            url: 'https://cdn.example.net/fresh-after-switch.mp3',
            expiresAt: 1_900_000,
            delivery: 'cdn_signed',
          },
        };
      },
    });

    const userA = makeUser({ uid: 'user-a' });
    const ep = makeEpisode();
    const pendingBeforeLogout = controller.getPlaybackUrl(ep.audioRef!, userA, ep);
    assert.equal(controller.getInFlightSize(), 1);

    // Simulate logout / account switch before response resolves
    controller.invalidate();
    assert.equal(controller.getCacheSize(), 0);
    assert.equal(controller.getInFlightSize(), 0);

    gate.resolve({
      ok: true,
      status: 200,
      unreachable: false,
      serverNotConfigured: false,
      data: {
        ok: true,
        url: 'https://cdn.example.net/stale-user-a.mp3',
        expiresAt: 1_900_000,
        delivery: 'cdn_signed',
      },
    });

    await assert.rejects(() => pendingBeforeLogout, (err: unknown) => {
      return err instanceof PlaybackAuthError && err.code === 'aborted';
    });

    // Stale response MUST NOT have polluted the cache
    assert.equal(controller.getCacheSize(), 0);

    const fresh = await controller.getPlaybackUrl(ep.audioRef!, userA, ep);
    assert.equal(fresh.url, 'https://cdn.example.net/fresh-after-switch.mp3');
    assert.equal(calls, 2);
  });

  it('aborts cleanly on rapid switching via AbortSignal without polluting cache or error state', async () => {
    const diag = new MediaDiagnosticsStore(true);
    let abortedCount = 0;

    const controller = createS3PlaybackController({
      diagnostics: diag,
      nowMs: () => 1_000_000,
      resolveUrl: (u) => u,
      fetchJson: async (_path, init) => {
        const sig = init?.signal as AbortSignal | undefined;
        return new Promise((resolve, reject) => {
          if (sig?.aborted) {
            abortedCount += 1;
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
            return;
          }
          sig?.addEventListener('abort', () => {
            abortedCount += 1;
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
          setTimeout(() => {
            resolve({
              ok: true,
              status: 200,
              unreachable: false,
              serverNotConfigured: false,
              data: {
                ok: true,
                url: 'https://cdn.example.net/final.mp3',
                expiresAt: 1_900_000,
                delivery: 'cdn_signed',
              },
            });
          }, 25);
        });
      },
    });

    const ac1 = new AbortController();
    const ep = makeEpisode();
    const user = makeUser();

    const pCancelled = controller.getPlaybackUrl(ep.audioRef!, user, ep, { signal: ac1.signal });
    ac1.abort();

    await assert.rejects(() => pCancelled, (err: unknown) => {
      return err instanceof PlaybackAuthError && err.code === 'aborted';
    });
    assert.equal(controller.getCacheSize(), 0);
    assert.equal(controller.getInFlightSize(), 0);
    assert.ok(abortedCount >= 1);

    const pSecond = await controller.getPlaybackUrl(ep.audioRef!, user, ep);
    assert.equal(pSecond.url, 'https://cdn.example.net/final.mp3');
    assert.equal(controller.getCacheSize(), 1);
  });

  it('renews expired cached URLs automatically when inside expiry safety buffer', async () => {
    let now = 1_000_000;
    let call = 0;

    const controller = createS3PlaybackController({
      nowMs: () => now,
      resolveUrl: (u) => u,
      fetchJson: async () => {
        call += 1;
        return {
          ok: true,
          status: 200,
          unreachable: false,
          serverNotConfigured: false,
          data: {
            ok: true,
            url: `https://cdn.example.net/signed-v${call}.mp3`,
            expiresAt: now + 120_000,
            delivery: 'cdn_signed',
          },
        };
      },
    });

    const user = makeUser();
    const ep = makeEpisode();
    const first = await controller.getPlaybackUrl(ep.audioRef!, user, ep);
    assert.equal(first.url, 'https://cdn.example.net/signed-v1.mp3');

    // Within TTL window -> cache hit
    now += 30_000;
    const cached = await controller.getPlaybackUrl(ep.audioRef!, user, ep);
    assert.equal(cached.url, 'https://cdn.example.net/signed-v1.mp3');
    assert.equal(call, 1);

    // Inside 45s safety buffer -> fresh authorization
    now += 60_000;
    const renewed = await controller.getPlaybackUrl(ep.audioRef!, user, ep);
    assert.equal(renewed.url, 'https://cdn.example.net/signed-v2.mp3');
    assert.equal(call, 2);
  });

  it('classifies 401 expired (retryable) vs 401 unauthenticated, 403 denied, 404 missing, 429 rate-limited (non-retryable)', () => {
    const expired = classifyPlaybackAuthError({
      status: 401,
      code: 'expired_or_invalid_token',
      error: 'Expired',
    });
    assert.equal(expired.code, 'expired');
    assert.equal(expired.retryable, true);

    const unauth = classifyPlaybackAuthError({
      status: 401,
      code: 'unauthenticated',
      error: 'Sign in required',
    });
    assert.equal(unauth.code, 'unauthenticated');
    assert.equal(unauth.retryable, false);

    const denied = classifyPlaybackAuthError({
      status: 403,
      code: 'no_access',
      error: 'Locked episode',
    });
    assert.equal(denied.code, 'denied');
    assert.equal(denied.retryable, false);

    const missing = classifyPlaybackAuthError({
      status: 404,
      code: 'file_not_found',
      error: 'Missing media',
    });
    assert.equal(missing.code, 'missing');
    assert.equal(missing.retryable, false);

    const limited = classifyPlaybackAuthError({
      status: 429,
      code: 'bandwidth_limit_reached',
      error: 'Budget exceeded',
    });
    assert.equal(limited.code, 'rate_limited');
    assert.equal(limited.retryable, false);
  });

  it('selects strictly ONE playback format (no dual-format preload) for audio-only, video-only, and hybrid', () => {
    const audioRef: MediaRef = { provider: 's3', id: 'audio/s/e.mp3', type: 'audio' };
    const videoRef: MediaRef = { provider: 's3', id: 'video/s/e.mp4', type: 'video' };

    assert.equal(selectPrimaryPlaybackRef({ audioRef, videoRef }, 'audio'), audioRef);
    assert.equal(selectPrimaryPlaybackRef({ audioRef, videoRef }, 'video'), videoRef);
    assert.equal(selectPrimaryPlaybackRef({ audioRef, videoRef: null }, 'video'), audioRef);
    assert.equal(selectPrimaryPlaybackRef({ audioRef: null, videoRef }, 'audio'), videoRef);
    assert.equal(selectPrimaryPlaybackRef({ audioRef: null, videoRef: null }, 'audio', null), null);
  });

  it('cleans up in-flight promise on failure so subsequent retry executes cleanly', async () => {
    let attempt = 0;
    const controller = createS3PlaybackController({
      nowMs: () => 1_000_000,
      resolveUrl: (u) => u,
      fetchJson: async () => {
        attempt += 1;
        if (attempt === 1) {
          return {
            ok: false,
            status: 403,
            unreachable: false,
            serverNotConfigured: false,
            code: 'no_access',
            error: 'Locked',
            data: { code: 'no_access', error: 'Locked' },
          };
        }
        return {
          ok: true,
          status: 200,
          unreachable: false,
          serverNotConfigured: false,
          data: {
            ok: true,
            url: 'https://cdn.example.net/unlocked.mp3',
            expiresAt: 1_900_000,
            delivery: 'cdn_signed',
          },
        };
      },
    });

    const user = makeUser();
    const ep = makeEpisode({ priceCoins: 5 });

    await assert.rejects(() => controller.getPlaybackUrl(ep.audioRef!, user, ep), (err: unknown) => {
      return err instanceof PlaybackAuthError && err.code === 'denied' && err.retryable === false;
    });
    assert.equal(controller.getInFlightSize(), 0);
    assert.equal(controller.getCacheSize(), 0);

    // Retry after unlock succeeds
    const unlocked = await controller.getPlaybackUrl(ep.audioRef!, user, ep);
    assert.equal(unlocked.url, 'https://cdn.example.net/unlocked.mp3');
    assert.equal(attempt, 2);
  });

  it('keeps mediaDiagnostics privacy-safe with hostname categories only', () => {
    assert.equal(
      classifyProviderCategory({
        delivery: 'cdn_signed',
        url: 'https://secret-edge.gcore.example/audio/ep.mp3?md5=TOP_SECRET&expires=123',
      }),
      'cdn'
    );
    assert.equal(
      classifyProviderCategory({
        delivery: 'authenticated_proxy_stream',
        url: '/api/storage/stream?token=TOP_SECRET_HMAC',
      }),
      'proxy'
    );
    assert.equal(classifyProviderCategory({ provider: 'demo', url: 'https://example.com' }), 'demo');
    assert.equal(classifyProviderCategory({ provider: 'unavailable', url: '' }), 'unavailable');
  });
});

describe('Phase 3 — Backend Explicit Projections, Unlock Skip & Missing Media Handling', () => {
  it('contains zero wildcard select=* queries in api/_lib/storage/storageHandlers.ts', () => {
    const filePath = path.resolve('api/_lib/storage/storageHandlers.ts');
    const source = fs
      .readFileSync(filePath, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    const wildcardMatches = source.match(/select=\*/g) ?? [];
    assert.equal(
      wildcardMatches.length,
      0,
      `Expected zero select=* in storageHandlers.ts, found ${wildcardMatches.length}`
    );
  });

  it('prevents dual audio+video prefetch in StoryDetailsPage.tsx and eager altRef prefetch in useAudioPlayer.tsx', () => {
    const storyDetails = fs.readFileSync(path.resolve('src/pages/StoryDetailsPage.tsx'), 'utf8');
    assert.ok(!storyDetails.includes('onMouseEnter={() => {'), 'Row hover prefetch should be removed');
    assert.ok(storyDetails.includes('selectPrimaryPlaybackRef'), 'StoryDetailsPage should prefetch single preferred format');

    const player = fs.readFileSync(path.resolve('src/hooks/useAudioPlayer.tsx'), 'utf8');
    assert.ok(player.includes("preload = 'metadata'"), 'HTMLAudioElement should use metadata preload');
    assert.ok(!player.includes('const altRef ='), 'useAudioPlayer must not eagerly prefetch alternate format');
    assert.ok(player.includes('isNearEpisodeEnd'), 'useAudioPlayer should gate next-episode prefetch to near end');

    const shorts = fs.readFileSync(path.resolve('src/components/VerticalShortsPlayer.tsx'), 'utf8');
    assert.ok(shorts.includes('preload="metadata"'), 'VerticalShortsPlayer video should use metadata preload');
    assert.ok(!shorts.includes('slides[focusedIndex + 1]'), 'VerticalShortsPlayer should prefetch focused slide only');
  });

  it('skips unlocks/daily_unlocks DB queries for free episodes and returns 401/403 for locked paid episodes', async () => {
    const queriedPaths: string[] = [];
    const originalFetch = globalThis.fetch;

    const env = {
      SUPABASE_URL: 'https://supa.example.test',
      SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key-1234567890',
      STORAGE_PROVIDER: 'b2',
      STORAGE_ENDPOINT: 'https://s3.us-west-004.backblazeb2.com',
      STORAGE_REGION: 'us-west-004',
      STORAGE_BUCKET: 'dhruv-test-bucket',
      STORAGE_ACCESS_KEY: 'key-id-1234',
      STORAGE_SECRET_KEY: 'secret-access-key-1234',
      MEDIA_SIGNING_SECRET: 'media-signing-secret-1234567890',
    };

    const userUid = '22222222-2222-4222-8222-222222222222';
    let episodePrice = 0;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      if (urlStr.includes('/auth/v1/user')) {
        return new Response(JSON.stringify({ id: userUid, email: 'user@test.local' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (urlStr.includes('/rest/v1/')) {
        const restPath = urlStr.split('/rest/v1/')[1] ?? '';
        queriedPaths.push(restPath);
        if (restPath.startsWith('profiles?')) {
          return new Response(
            JSON.stringify([{ id: userUid, email: 'user@test.local', role: 'listener', banned: false, is_disabled: false }]),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (restPath.startsWith('sessions?')) {
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (restPath.startsWith('episodes?')) {
          return new Response(
            JSON.stringify([{
              id: 'ep-free-1',
              story_id: 'story-1',
              creator_owner_uid: 'creator-1',
              price_stars: episodePrice,
              media_ref: { provider: 's3', id: 'Dhruv-Tales/dhruv-studio_48291037564/mahabharat_k7m4p9q2/ep-1/audio/ep-1-v1.mp3', type: 'audio' },
              audio_ref: { provider: 's3', id: 'Dhruv-Tales/dhruv-studio_48291037564/mahabharat_k7m4p9q2/ep-1/audio/ep-1-v1.mp3', type: 'audio' },
              is_deleted: false,
            }]),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (restPath.startsWith('economy_settings?')) {
          return new Response(JSON.stringify([{ id: 'economy', daily_free_enabled: true, daily_free_limit: 1 }]), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (restPath.startsWith('stories?')) {
          return new Response(JSON.stringify([{ id: 'story-1', price_override_coins: null, is_deleted: false }]), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (restPath.startsWith('unlocks?') || restPath.startsWith('daily_unlocks?')) {
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (urlStr.includes('backblazeb2.com')) {
        const rangeHeader = 'bytes=0-15';
        return new Response(new Uint8Array(16), {
          status: 206,
          headers: {
            'content-type': 'audio/mpeg',
            'content-range': 'bytes 0-15/1024',
            'content-length': '16',
            'accept-ranges': 'bytes',
            'etag': '"abc123"',
          },
        });
        void rangeHeader;
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    try {
      // 1. Free episode -> skips unlocks & daily_unlocks completely
      episodePrice = 0;
      queriedPaths.length = 0;
      const freeRes = await handleStorageApiRequest(
        'playback-url',
        new Request('https://tales.example.com/api/storage/playback-url', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer valid-jwt',
          },
          body: JSON.stringify({ episodeId: 'ep-free-1', format: 'audio' }),
        }),
        new URL('https://tales.example.com/api/storage/playback-url'),
        env,
        {}
      );
      assert.equal(freeRes.status, 200);
      const freeData = (await freeRes.json()) as { ok?: boolean; url?: string; delivery?: string };
      assert.equal(freeData.ok, true);
      assert.equal(freeData.delivery, 'authenticated_proxy_stream');
      assert.ok(freeData.url?.startsWith('/api/storage/stream?token='));
      assert.ok(!queriedPaths.some((p) => p.startsWith('unlocks?')), 'Free episode must skip unlocks query');
      assert.ok(!queriedPaths.some((p) => p.startsWith('daily_unlocks?')), 'Free episode must skip daily_unlocks query');
      assert.ok(queriedPaths.every((p) => !p.includes('select=*')), 'No wildcard select=* allowed');

      // 1b. Proxy stream preserves HTTP 206 Partial Content, Content-Range, Content-Length, Accept-Ranges, private no-store
      const streamUrl = `https://tales.example.com${freeData.url}`;
      const rangeRes = await handleStorageApiRequest(
        'stream',
        new Request(streamUrl, {
          method: 'GET',
          headers: { Range: 'bytes=0-15' },
        }),
        new URL(streamUrl),
        env,
        {}
      );
      assert.equal(rangeRes.status, 206);
      assert.equal(rangeRes.headers.get('content-range'), 'bytes 0-15/1024');
      assert.equal(rangeRes.headers.get('content-length'), '16');
      assert.equal(rangeRes.headers.get('accept-ranges'), 'bytes');
      assert.equal(rangeRes.headers.get('cache-control'), 'private, no-store');
      assert.equal(rangeRes.headers.get('x-content-type-options'), 'nosniff');

      // 1c. HEAD request returns headers with empty body
      const headRes = await handleStorageApiRequest(
        'stream',
        new Request(streamUrl, {
          method: 'HEAD',
          headers: { Range: 'bytes=0-15' },
        }),
        new URL(streamUrl),
        env,
        {}
      );
      assert.equal(headRes.status, 206);
      assert.equal((await headRes.arrayBuffer()).byteLength, 0);

      // 2. Paid locked episode -> queries unlocks & daily_unlocks and denies with 403
      episodePrice = 10;
      queriedPaths.length = 0;
      const paidRes = await handleStorageApiRequest(
        'playback-url',
        new Request('https://tales.example.com/api/storage/playback-url', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer valid-jwt',
          },
          body: JSON.stringify({ episodeId: 'ep-free-1', format: 'audio' }),
        }),
        new URL('https://tales.example.com/api/storage/playback-url'),
        env,
        {}
      );
      assert.equal(paidRes.status, 403);
      assert.ok(queriedPaths.some((p) => p.startsWith('unlocks?')), 'Paid episode must verify unlocks');
      assert.ok(queriedPaths.some((p) => p.startsWith('daily_unlocks?')), 'Paid episode must verify daily_unlocks');
      assert.ok(queriedPaths.every((p) => !p.includes('select=*')), 'No wildcard select=* allowed');

      // 3. Unauthenticated paid episode -> denies with 401 without querying unlocks
      queriedPaths.length = 0;
      const guestPaidRes = await handleStorageApiRequest(
        'playback-url',
        new Request('https://tales.example.com/api/storage/playback-url', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ episodeId: 'ep-free-1', format: 'audio' }),
        }),
        new URL('https://tales.example.com/api/storage/playback-url'),
        env,
        {}
      );
      assert.equal(guestPaidRes.status, 401);
      assert.ok(!queriedPaths.some((p) => p.startsWith('unlocks?')));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('forwards HTTP 416 Range Not Satisfiable cleanly without turning it into 502', async () => {
    const originalFetch = globalThis.fetch;
    const env = {
      SUPABASE_URL: 'https://supa.example.test',
      SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key-1234567890',
      STORAGE_PROVIDER: 'b2',
      STORAGE_ENDPOINT: 'https://s3.us-west-004.backblazeb2.com',
      STORAGE_REGION: 'us-west-004',
      STORAGE_BUCKET: 'dhruv-test-bucket',
      STORAGE_ACCESS_KEY: 'key-id-1234',
      STORAGE_SECRET_KEY: 'secret-access-key-1234',
      MEDIA_SIGNING_SECRET: 'media-signing-secret-1234567890',
    };

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      if (urlStr.includes('/rest/v1/episodes?')) {
        return new Response(
          JSON.stringify([{
            id: 'ep-416',
            story_id: 'story-1',
            creator_owner_uid: 'creator-1',
            price_stars: 0,
            media_ref: { provider: 's3', id: 'Dhruv-Tales/dhruv-studio_48291037564/mahabharat_k7m4p9q2/ep-1/audio/ep-1-v1.mp3', type: 'audio' },
            audio_ref: { provider: 's3', id: 'Dhruv-Tales/dhruv-studio_48291037564/mahabharat_k7m4p9q2/ep-1/audio/ep-1-v1.mp3', type: 'audio' },
            is_deleted: false,
          }]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (urlStr.includes('/rest/v1/')) {
        return new Response(JSON.stringify([{ id: 'story-1', price_override_coins: null, is_deleted: false }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (urlStr.includes('backblazeb2.com')) {
        return new Response(null, {
          status: 416,
          headers: { 'content-range': 'bytes */1024' },
        });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    try {
      const authRes = await handleStorageApiRequest(
        'playback-url',
        new Request('https://tales.example.com/api/storage/playback-url', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ episodeId: 'ep-416', format: 'audio' }),
        }),
        new URL('https://tales.example.com/api/storage/playback-url'),
        env,
        {}
      );
      const data = (await authRes.json()) as { url?: string };
      const streamUrl = `https://tales.example.com${data.url}`;
      const res = await handleStorageApiRequest(
        'stream',
        new Request(streamUrl, {
          method: 'GET',
          headers: { Range: 'bytes=5000-6000' },
        }),
        new URL(streamUrl),
        env,
        {}
      );
      assert.equal(res.status, 416);
      assert.equal(res.headers.get('content-range'), 'bytes */1024');
      assert.equal(res.headers.get('accept-ranges'), 'bytes');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
