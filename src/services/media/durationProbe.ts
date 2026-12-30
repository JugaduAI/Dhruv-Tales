/**
 * Pure duration validation, playback clamping, bounded read retry/backoff,
 * bounded concurrency helpers, and off-screen browser media metadata probing.
 *
 * ZERO Node.js built-ins — safe in browser bundles and Node unit tests.
 */

export const MIN_MEDIA_DURATION_SEC = 1;
export const MAX_MEDIA_DURATION_SEC = 86_400;

export function isValidMediaDurationSec(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value > 0 &&
    value <= MAX_MEDIA_DURATION_SEC
  );
}

export function normalizeMediaDurationSec(value: unknown): number | null {
  if (!isValidMediaDurationSec(value)) return null;
  const rounded = Math.round(value);
  if (rounded < MIN_MEDIA_DURATION_SEC || rounded > MAX_MEDIA_DURATION_SEC) return null;
  return rounded;
}

export type MediaUrlProbeFailureReason =
  | 'invalid_url'
  | 'unsupported_category'
  | 'no_dom'
  | 'aborted'
  | 'timeout'
  | 'metadata_error'
  | 'invalid_duration';

export type MediaUrlProbeResult =
  | { ok: true; durationSec: number }
  | { ok: false; reason: MediaUrlProbeFailureReason; message: string };

/**
 * Probes an audio/video URL's duration in the browser using `preload="metadata"`.
 * Never autoplays, never buffers the full file intentionally, never persists the URL,
 * and strictly releases DOM listeners, timers, and media element src on exit.
 */
export function probeMediaUrlDurationSec(
  url: string,
  category: 'audio' | 'video' | string,
  options?: { timeoutMs?: number; signal?: AbortSignal }
): Promise<MediaUrlProbeResult> {
  if (category !== 'audio' && category !== 'video') {
    return Promise.resolve({
      ok: false,
      reason: 'unsupported_category',
      message: 'Duration probing is supported only for audio and video files.',
    });
  }
  const cleanUrl = typeof url === 'string' ? url.trim() : '';
  if (!cleanUrl || !/^https?:\/\//i.test(cleanUrl)) {
    return Promise.resolve({
      ok: false,
      reason: 'invalid_url',
      message: 'Preview URL is missing or invalid.',
    });
  }
  if (options?.signal?.aborted) {
    return Promise.resolve({
      ok: false,
      reason: 'aborted',
      message: 'Duration probe cancelled.',
    });
  }
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    return Promise.resolve({
      ok: false,
      reason: 'no_dom',
      message: 'Browser media probing is unavailable in this environment.',
    });
  }

  const timeoutMs = Math.max(500, Math.min(30_000, options?.timeoutMs ?? 10_000));

  return new Promise<MediaUrlProbeResult>((resolve) => {
    let settled = false;
    const el = document.createElement(category === 'video' ? 'video' : 'audio');
    el.preload = 'metadata';
    el.muted = true;
    el.crossOrigin = 'anonymous';

    const onAbort = () => {
      finish({ ok: false, reason: 'aborted', message: 'Duration probe cancelled.' });
    };

    const finish = (result: MediaUrlProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (options?.signal) {
        options.signal.removeEventListener('abort', onAbort);
      }
      el.onloadedmetadata = null;
      el.ondurationchange = null;
      el.onerror = null;
      try {
        el.pause();
      } catch {
        // ignore
      }
      try {
        el.removeAttribute('src');
        el.src = '';
        el.load();
      } catch {
        // ignore cleanup errors
      }
      resolve(result);
    };

    const readDuration = (): MediaUrlProbeResult | null => {
      const d = el.duration;
      if (typeof d !== 'number' || !Number.isFinite(d) || d <= 0) {
        return null;
      }
      const rounded = normalizeMediaDurationSec(d);
      if (rounded === null) {
        return {
          ok: false,
          reason: 'invalid_duration',
          message: 'Media reported an out-of-range duration.',
        };
      }
      return { ok: true, durationSec: rounded };
    };

    const timer = setTimeout(() => {
      finish({
        ok: false,
        reason: 'timeout',
        message: 'Timed out while reading media metadata.',
      });
    }, timeoutMs);

    if (options?.signal) {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    el.onloadedmetadata = () => {
      const res = readDuration();
      if (res) {
        finish(res);
      } else {
        finish({
          ok: false,
          reason: 'invalid_duration',
          message: 'Media file did not expose a finite positive duration.',
        });
      }
    };

    el.ondurationchange = () => {
      const res = readDuration();
      if (res?.ok) finish(res);
    };

    el.onerror = () => {
      finish({
        ok: false,
        reason: 'metadata_error',
        message: 'Browser could not read metadata from this preview URL (expired, blocked by CORS, or unsupported codec).',
      });
    };

    el.src = cleanUrl;
    try {
      el.load();
    } catch {
      // ignore load() errors; onerror/timeout handles cleanly
    }
  });
}

export function isTransientReadStatus(status?: number | null): boolean {
  return status === 408 || status === 429 || status === 502 || status === 503 || status === 504;
}

export async function runWithReadRetry<T>(
  operation: () => Promise<T>,
  options?: {
    maxRetries?: number;
    baseDelayMs?: number;
    shouldRetry?: (error: unknown) => boolean;
    sleep?: (ms: number) => Promise<void>;
  }
): Promise<T> {
  const maxRetries = Math.max(0, Math.min(3, options?.maxRetries ?? 2));
  const baseDelayMs = Math.max(50, options?.baseDelayMs ?? 300);
  const sleep = options?.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const shouldRetry =
    options?.shouldRetry ??
    ((err: unknown) => {
      const status =
        typeof (err as { status?: unknown })?.status === 'number'
          ? (err as { status: number }).status
          : null;
      if (status !== null) {
        return isTransientReadStatus(status);
      }
      const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
      return (
        msg.includes('network') ||
        msg.includes('timeout') ||
        msg.includes('temporarily') ||
        msg.includes('failed to fetch') ||
        msg.includes('503') ||
        msg.includes('502') ||
        msg.includes('504')
      );
    });

  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await operation();
    } catch (err) {
      lastError = err;
      if (attempt >= maxRetries || !shouldRetry(err)) {
        throw err;
      }
      const delay = baseDelayMs * Math.pow(2, attempt);
      await sleep(delay);
    }
  }
  throw lastError;
}

export async function runWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  shouldStop?: () => boolean
): Promise<Array<{ index: number; item: T; ok: boolean; value?: R; error?: unknown }>> {
  const limit = Math.max(1, Math.min(6, Math.floor(concurrency)));
  const results: Array<{ index: number; item: T; ok: boolean; value?: R; error?: unknown }> = [];
  let cursor = 0;

  const runWorker = async () => {
    while (cursor < items.length) {
      if (shouldStop?.()) break;
      const index = cursor++;
      const item = items[index];
      try {
        const value = await worker(item, index);
        results.push({ index, item, ok: true, value });
      } catch (error) {
        results.push({ index, item, ok: false, error });
      }
    }
  };

  const workers: Promise<void>[] = [];
  for (let i = 0; i < Math.min(limit, items.length); i++) {
    workers.push(runWorker());
  }
  await Promise.all(workers);
  results.sort((a, b) => a.index - b.index);
  return results;
}
