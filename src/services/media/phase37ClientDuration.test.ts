import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mapEpisodeRow } from '../supabase/mappers.js';
import {
  isValidMediaDurationSec,
  normalizeMediaDurationSec,
  probeMediaUrlDurationSec,
  runWithConcurrency,
  runWithReadRetry,
} from './durationProbe.js';
import {
  applyEpisodeMediaVersionUpdate,
  clampPlaybackPosition,
  formatEpisodeDurationOrUnknown,
  resolveDisplayEpisodeDurationSec,
  resolveInitialPlaybackDurationSec,
} from './durationHelper.js';

describe('Phase 3.7 / 3.7.1 — Client Duration Isolation, Provenance State, Probe Safety & Concurrency', () => {
  it('validates & normalizes durations safely and rejects impossible values', () => {
    assert.equal(isValidMediaDurationSec(18), true);
    assert.equal(isValidMediaDurationSec(24.4), true);
    assert.equal(normalizeMediaDurationSec(24.6), 25);
    for (const bad of [null, undefined, 0, -5, Number.NaN, Number.POSITIVE_INFINITY, 86401, '18']) {
      assert.equal(isValidMediaDurationSec(bad), false);
      assert.equal(normalizeMediaDurationSec(bad), null);
    }
  });

  it('fails softly on non-DOM or invalid URL probes without throwing', async () => {
    const badCat = await probeMediaUrlDurationSec('https://cdn.example.com/a.webp', 'thumbnail');
    assert.equal(badCat.ok, false);
    if (!badCat.ok) assert.equal(badCat.reason, 'unsupported_category');

    const badUrl = await probeMediaUrlDurationSec('javascript:alert(1)', 'audio');
    assert.equal(badUrl.ok, false);
    if (!badUrl.ok) assert.equal(badUrl.reason, 'invalid_url');

    const noDom = await probeMediaUrlDurationSec('https://cdn.example.com/ep1.mp3', 'audio');
    assert.equal(noDom.ok, false);
    if (!noDom.ok) assert.equal(noDom.reason, 'no_dom');
  });

  it('fixes reproduced 24s -> NULL restore -> reload -> repair 18s flow via real mapEpisodeRow and helpers', () => {
    const fmt = (sec: number) => `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;

    // Simulate DB row reloaded right after restoring archived audio (NULL duration) over 24s audio
    const reloadedUnknown = mapEpisodeRow({
      id: 'ep-bug',
      story_id: 'story-a',
      episode_number: 1,
      title: 'Bug Ep',
      duration_sec: 24,
      audio_duration_sec: null,
      video_duration_sec: null,
      audio_duration_state: 'unknown',
      video_duration_state: 'legacy',
      media_ref: { provider: 's3', id: 'Dhruv-Tales/u/story-a/ep-bug/audio/v1.mp3', type: 'audio' },
      audio_ref: { provider: 's3', id: 'Dhruv-Tales/u/story-a/ep-bug/audio/v1.mp3', type: 'audio' },
    });
    assert.equal(reloadedUnknown.audioDurationState, 'unknown');
    assert.equal(reloadedUnknown.audioDurationSec, undefined);
    assert.equal(
      resolveInitialPlaybackDurationSec({
        episode: reloadedUnknown,
        format: 'audio',
        priorHistory: { durationSec: 24 },
      }),
      0
    );
    assert.equal(resolveDisplayEpisodeDurationSec(reloadedUnknown), 0);
    assert.equal(formatEpisodeDurationOrUnknown(resolveDisplayEpisodeDurationSec(reloadedUnknown), fmt), '—');

    // Simulate repair to 18s
    const reloadedRepaired = mapEpisodeRow({
      id: 'ep-bug',
      story_id: 'story-a',
      episode_number: 1,
      title: 'Bug Ep',
      duration_sec: 18,
      audio_duration_sec: 18,
      video_duration_sec: null,
      audio_duration_state: 'verified',
      video_duration_state: 'legacy',
      media_ref: { provider: 's3', id: 'Dhruv-Tales/u/story-a/ep-bug/audio/v1.mp3', type: 'audio' },
      audio_ref: { provider: 's3', id: 'Dhruv-Tales/u/story-a/ep-bug/audio/v1.mp3', type: 'audio' },
    });
    assert.equal(
      resolveInitialPlaybackDurationSec({
        episode: reloadedRepaired,
        format: 'audio',
        priorHistory: { durationSec: 24 },
      }),
      18
    );
    assert.equal(formatEpisodeDurationOrUnknown(resolveDisplayEpisodeDurationSec(reloadedRepaired), fmt), '0:18');

    // In-memory restore update marks audioDurationState='unknown' immediately
    const restoredInMem = applyEpisodeMediaVersionUpdate(reloadedRepaired, {
      category: 'audio',
      objectPath: 'Dhruv-Tales/u/story-a/ep-bug/audio/v0.mp3',
      durationSec: null,
      audioMediaRevision: 4,
    });
    assert.equal(restoredInMem.audioDurationState, 'unknown');
    assert.equal(restoredInMem.audioDurationSec, undefined);
    assert.equal(resolveDisplayEpisodeDurationSec(restoredInMem), 0);
  });

  it('isolates format durations across full legacy/hybrid/unknown/shorter-format matrix', () => {
    // Hybrid audio=18s, video unmeasured -> switching to video MUST NOT display 18s
    assert.equal(
      resolveInitialPlaybackDurationSec({
        episode: { durationSec: 18, audioDurationSec: 18, videoDurationSec: undefined, audioDurationState: 'verified', videoDurationState: 'unknown' },
        format: 'video',
      }),
      0
    );
    // Hybrid video=38s, audio unmeasured -> switching to audio MUST NOT display 38s
    assert.equal(
      resolveInitialPlaybackDurationSec({
        episode: { durationSec: 38, audioDurationSec: undefined, videoDurationSec: 38, audioDurationState: 'unknown', videoDurationState: 'verified' },
        format: 'audio',
      }),
      0
    );
    // Hybrid audio=24s, video=18s -> shorter format switch returns exact slot duration
    assert.equal(
      resolveInitialPlaybackDurationSec({
        episode: { durationSec: 24, audioDurationSec: 24, videoDurationSec: 18, audioDurationState: 'verified', videoDurationState: 'verified' },
        format: 'video',
      }),
      18
    );
    assert.equal(
      resolveInitialPlaybackDurationSec({
        episode: { durationSec: 18, audioDurationSec: 18, videoDurationSec: 24, audioDurationState: 'verified', videoDurationState: 'verified' },
        format: 'audio',
      }),
      18
    );
    // Both explicitly unknown -> returns 0 despite stale durationSec=24
    assert.equal(
      resolveInitialPlaybackDurationSec({
        episode: { durationSec: 24, audioDurationState: 'unknown', videoDurationState: 'unknown' },
        format: 'audio',
      }),
      0
    );
    assert.equal(
      resolveInitialPlaybackDurationSec({
        episode: { durationSec: 24, audioDurationState: 'unknown', videoDurationState: 'unknown' },
        format: 'video',
      }),
      0
    );
    // Legacy episode with trustworthy durationSec and no explicit unknown state still resolves durationSec
    assert.equal(
      resolveInitialPlaybackDurationSec({
        episode: { durationSec: 40, audioDurationState: 'legacy', videoDurationState: 'legacy' },
        format: 'video',
      }),
      40
    );
    // Video update on hybrid episode preserves episodes.durationSec and audioDurationSec
    const hybrid = mapEpisodeRow({
      id: 'ep-hyb',
      story_id: 'story-a',
      episode_number: 1,
      title: 'Hybrid',
      duration_sec: 18,
      audio_duration_sec: 18,
      video_duration_sec: 24,
      audio_duration_state: 'verified',
      video_duration_state: 'verified',
      media_ref: { provider: 's3', id: 'Dhruv-Tales/u/story-a/ep-hyb/audio/v1.mp3', type: 'audio' },
      audio_ref: { provider: 's3', id: 'Dhruv-Tales/u/story-a/ep-hyb/audio/v1.mp3', type: 'audio' },
      video_media_ref: { provider: 's3', id: 'Dhruv-Tales/u/story-a/ep-hyb/video/v1.mp4', type: 'video' },
    });
    const afterVideoRestore = applyEpisodeMediaVersionUpdate(hybrid, {
      category: 'video',
      objectPath: 'Dhruv-Tales/u/story-a/ep-hyb/video/v2.mp4',
      durationSec: 42,
      videoMediaRevision: 3,
    });
    assert.equal(afterVideoRestore.durationSec, 18);
    assert.equal(afterVideoRestore.audioDurationSec, 18);
    assert.equal(afterVideoRestore.videoDurationSec, 42);
    assert.equal(afterVideoRestore.videoDurationState, 'verified');

    // Clamp safety
    assert.equal(clampPlaybackPosition(Number.NaN, 100), 0);
    assert.equal(clampPlaybackPosition(-10, 100), 0);
    assert.equal(clampPlaybackPosition(150, 100), 100);
    assert.equal(clampPlaybackPosition(42, 0), 42);
  });

  it('retries transient read errors with bounded backoff and never retries 4xx authorization/validation errors', async () => {
    let attempts = 0;
    const delays: number[] = [];
    const val = await runWithReadRetry(
      async () => {
        attempts += 1;
        if (attempts < 3) {
          const err = new Error('HTTP 503') as Error & { status: number };
          err.status = 503;
          throw err;
        }
        return 'ok';
      },
      { maxRetries: 2, baseDelayMs: 100, sleep: async (ms) => { delays.push(ms); } }
    );
    assert.equal(val, 'ok');
    assert.equal(attempts, 3);
    assert.deepEqual(delays, [100, 200]);

    let authAttempts = 0;
    await assert.rejects(async () => {
      await runWithReadRetry(
        async () => {
          authAttempts += 1;
          const err = new Error('Forbidden') as Error & { status: number };
          err.status = 403;
          throw err;
        },
        { maxRetries: 2, baseDelayMs: 50, sleep: async () => {} }
      );
    });
    assert.equal(authAttempts, 1);
  });

  it('caps bulk concurrency and respects cancellation signal', async () => {
    let inFlight = 0;
    let peak = 0;
    let stop = false;
    const results = await runWithConcurrency(
      [1, 2, 3, 4, 5, 6],
      2,
      async (item) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 15));
        if (item === 2) stop = true;
        inFlight -= 1;
        return item * 10;
      },
      () => stop
    );
    assert.ok(peak <= 2);
    assert.ok(results.length < 6);
  });
});
