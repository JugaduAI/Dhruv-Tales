/**
 * Lightweight, bounded in-memory session diagnostics for API latency and cache efficiency.
 *
 * SECURITY & PRIVACY RULES:
 * - Lives ONLY in browser memory (this tab/session). NEVER writes to Supabase.
 * - NEVER stores tokens, Authorization headers, request/response bodies, query strings,
 *   user IDs, emails, object paths, signed URLs, or full external URLs.
 * - All paths are normalized into coarse endpoint categories (e.g. `/api/coins/wallet`).
 */

import { publicAppCache, type CacheStats } from '../cache/appCache';

export interface EndpointMetricSample {
  endpoint: string;
  method: string;
  status: number;
  ok: boolean;
  durationMs: number;
  timedOut: boolean;
  unreachable: boolean;
  atMs: number;
}

export interface EndpointSummaryRow {
  endpoint: string;
  count: number;
  failures: number;
  avgMs: number;
  maxMs: number;
}

export interface SessionPerfSnapshot {
  scope: 'browser_session';
  startedAtMs: number;
  lastUpdatedAtMs: number;
  totalRequests: number;
  succeeded: number;
  failed: number;
  timedOut: number;
  unreachable: number;
  walletReads: Record<string,number>;
  playbackOutcomes: Record<string,number>;
  cancelled: number;
  avgLatencyMs: number;
  p95LatencyMs: number;
  slowEndpoints: EndpointSummaryRow[];
  recentSamples: EndpointMetricSample[];
  publicCache: CacheStats & { hitRatePct: number };
}

const MAX_RECENT_SAMPLES = 40;
const MAX_ENDPOINT_BUCKETS = 30;
const MAX_LATENCY_WINDOW = 200;

interface EndpointBucket {
  count: number;
  failures: number;
  totalMs: number;
  maxMs: number;
}

let startedAtMs = Date.now();
let lastUpdatedAtMs = startedAtMs;
let totalRequests = 0;
let succeeded = 0;
let failed = 0;
let timedOut = 0;
let unreachable = 0;
let cancelled = 0;
const walletReads = new Map<string,number>();
const playbackOutcomes = new Map<string,number>();
export function recordWalletRead(reason: string) {
  if (!/^(init|manual|wallet_open|focus|visibility|pageshow|online|cross_tab|post_checkout|post_unlock|post_adjust|reconcile_payment|verification_fallback)$/.test(reason)) return;
  walletReads.set(reason,(walletReads.get(reason) ?? 0)+1);
}
const latencyWindow: number[] = [];
const recentSamples: EndpointMetricSample[] = [];
const endpointBuckets = new Map<string, EndpointBucket>();

/**
 * Strips origins, query strings, fragments, UUIDs, and dynamic ID segments so
 * recorded endpoint categories never contain PII, tokens, or signed URLs.
 */
export function normalizeEndpointCategory(rawPath: string): string {
  const input = (rawPath || '').trim();
  if (!input) return 'unknown';

  let pathname = input;
  if (/^https?:\/\//i.test(input)) {
    try {
      pathname = new URL(input).pathname;
    } catch {
      return '/external';
    }
  } else {
    const qIdx = pathname.indexOf('?');
    if (qIdx >= 0) pathname = pathname.slice(0, qIdx);
    const hIdx = pathname.indexOf('#');
    if (hIdx >= 0) pathname = pathname.slice(0, hIdx);
  }

  const normalized = pathname
    .split('/')
    .map((seg) => {
      if (!seg) return '';
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg)) {
        return ':id';
      }
      if (/^\d{4,}$/.test(seg)) {
        return ':num';
      }
      return seg.slice(0, 40);
    })
    .join('/');

  return normalized.startsWith('/') ? normalized : `/${normalized}`;
}

export function recordApiRequestMetric(input: {
  path: string;
  method?: string;
  status: number;
  ok: boolean;
  durationMs: number;
  timedOut?: boolean;
  unreachable?: boolean;
  cancelled?: boolean;
  invalidResponse?: boolean;
}): void {
  const endpoint = normalizeEndpointCategory(input.path);
  const method = (input.method || 'GET').toUpperCase().slice(0, 10);
  const durationMs = Math.max(0, Math.round(Number.isFinite(input.durationMs) ? input.durationMs : 0));
  const nowMs = Date.now();
  const isTimedOut = Boolean(input.timedOut);
  const aborted = !isTimedOut && !!input.cancelled;
  const isUnreachable = Boolean(input.unreachable && !aborted && !isTimedOut && !input.status && !input.invalidResponse);
  if (aborted) cancelled++;
  if (endpoint === '/api/storage/playback-url') {
    const key = input.ok ? 'success' : isTimedOut ? 'timeout' : aborted ? 'cancelled'
      : input.status >= 400 ? 'HTTP ' + input.status : input.invalidResponse || input.status ? 'invalid response' : 'transport';
    playbackOutcomes.set(key,(playbackOutcomes.get(key) ?? 0)+1);
  }

  totalRequests += 1;
  lastUpdatedAtMs = nowMs;
  if (input.ok) {
    succeeded += 1;
  } else {
    failed += 1;
  }
  if (isTimedOut) timedOut += 1;
  if (isUnreachable) unreachable += 1;

  latencyWindow.push(durationMs);
  if (latencyWindow.length > MAX_LATENCY_WINDOW) {
    latencyWindow.shift();
  }

  recentSamples.push({
    endpoint,
    method,
    status: input.status,
    ok: input.ok,
    durationMs,
    timedOut: isTimedOut,
    unreachable: isUnreachable,
    atMs: nowMs,
  });
  if (recentSamples.length > MAX_RECENT_SAMPLES) {
    recentSamples.shift();
  }

  const existing = endpointBuckets.get(endpoint);
  if (existing) {
    existing.count += 1;
    if (!input.ok) existing.failures += 1;
    existing.totalMs += durationMs;
    if (durationMs > existing.maxMs) existing.maxMs = durationMs;
  } else {
    if (endpointBuckets.size >= MAX_ENDPOINT_BUCKETS) {
      const oldestKey = endpointBuckets.keys().next().value;
      if (oldestKey !== undefined) {
        endpointBuckets.delete(oldestKey);
      }
    }
    endpointBuckets.set(endpoint, {
      count: 1,
      failures: input.ok ? 0 : 1,
      totalMs: durationMs,
      maxMs: durationMs,
    });
  }
}

export function computePercentile(values: number[], percentile: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((percentile / 100) * sorted.length) - 1;
  const idx = Math.max(0, Math.min(sorted.length - 1, rank));
  return sorted[idx];
}

export function getSessionPerfSnapshot(): SessionPerfSnapshot {
  const avgLatencyMs =
    latencyWindow.length > 0
      ? Math.round(latencyWindow.reduce((sum, v) => sum + v, 0) / latencyWindow.length)
      : 0;
  const p95LatencyMs = computePercentile(latencyWindow, 95);

  const slowEndpoints: EndpointSummaryRow[] = Array.from(endpointBuckets.entries())
    .map(([endpoint, bucket]) => ({
      endpoint,
      count: bucket.count,
      failures: bucket.failures,
      avgMs: bucket.count > 0 ? Math.round(bucket.totalMs / bucket.count) : 0,
      maxMs: bucket.maxMs,
    }))
    .sort((a, b) => b.avgMs - a.avgMs)
    .slice(0, 6);

  const cacheStats = publicAppCache.getStats();
  const totalLookups = cacheStats.hits + cacheStats.misses;
  const hitRatePct = totalLookups > 0 ? Math.round((cacheStats.hits / totalLookups) * 100) : 0;

  return {
    scope: 'browser_session',
    startedAtMs,
    lastUpdatedAtMs,
    totalRequests,
    succeeded,
    failed,
    timedOut,
    unreachable,
    cancelled,
    walletReads: Object.fromEntries(walletReads),
    playbackOutcomes: Object.fromEntries(playbackOutcomes),
    avgLatencyMs,
    p95LatencyMs,
    slowEndpoints,
    recentSamples: [...recentSamples].reverse(),
    publicCache: {
      ...cacheStats,
      hitRatePct,
    },
  };
}

export function resetSessionPerfDiagnostics(): void {
  startedAtMs = Date.now();
  lastUpdatedAtMs = startedAtMs;
  totalRequests = 0;
  succeeded = 0;
  failed = 0;
  timedOut = 0;
  unreachable = 0;
  cancelled = 0;
  walletReads.clear();
  playbackOutcomes.clear();
  latencyWindow.length = 0;
  recentSamples.length = 0;
  endpointBuckets.clear();
}
