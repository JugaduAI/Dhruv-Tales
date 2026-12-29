/**
 * Lightweight, in-memory, privacy-safe dev-only diagnostics for media delivery.
 *
 * Security & privacy guarantees:
 * - Active ONLY in development (or when explicitly enabled in unit tests).
 * - NEVER stores full signed URLs, query parameters, signing tokens, secrets,
 *   cookies, Authorization headers, or user emails.
 * - Categorizes playback endpoints strictly by high-level provider category:
 *   `'cdn' | 'proxy' | 'demo' | 'unavailable' | 'other'`.
 * - Zero production telemetry, zero external calls, zero Supabase writes.
 */

export type MediaProviderCategory = 'cdn' | 'proxy' | 'demo' | 'unavailable' | 'other';
export type MediaDiagnosticStatus =
  | 'ok'
  | 'cache_hit'
  | 'dedup_hit'
  | 'expired'
  | 'unauthenticated'
  | 'denied'
  | 'missing'
  | 'rate_limited'
  | 'aborted'
  | 'error';

export interface MediaDiagnosticEvent {
  at: number;
  format: 'audio' | 'video';
  providerCategory: MediaProviderCategory;
  status: MediaDiagnosticStatus;
  durationMs?: number;
  httpStatus?: number;
  rangeObserved?: boolean;
  transferredBytes?: number;
}

export interface MediaDiagnosticsSnapshot {
  enabled: boolean;
  playbackUrlRequests: number;
  cacheHits: number;
  duplicateSuppressed: number;
  cancellations: number;
  retries: number;
  authFailures: number;
  lastFormat: 'audio' | 'video' | null;
  lastProviderCategory: MediaProviderCategory | null;
  lastStatus: MediaDiagnosticStatus | null;
  lastStartupMs: number | null;
  rangeObserved: boolean;
  recentEvents: ReadonlyArray<MediaDiagnosticEvent>;
}

const MAX_RECENT_EVENTS = 25;

function detectDevMode(): boolean {
  try {
    const meta = import.meta as ImportMeta & { env?: { DEV?: boolean; MODE?: string } };
    if (meta?.env?.DEV === true) return true;
    if (meta?.env?.MODE === 'development') return true;
  } catch {
    // Node/test environment without Vite import.meta.env
  }
  return false;
}

/**
 * Maps a resolved playback URL or delivery mode to a safe category label.
 * Strips all hostnames, paths, and query strings so signed tokens never leak.
 */
export function classifyProviderCategory(input: {
  delivery?: string | null;
  url?: string | null;
  provider?: string | null;
}): MediaProviderCategory {
  if (input.provider === 'demo') return 'demo';
  if (input.provider === 'unavailable') return 'unavailable';
  if (input.delivery === 'cdn_signed') return 'cdn';
  if (input.delivery === 'authenticated_proxy_stream') return 'proxy';
  const raw = (input.url ?? '').trim();
  if (!raw) return 'other';
  if (raw.includes('/api/storage/stream') || raw.includes('/api/media/proxy')) {
    return 'proxy';
  }
  if (/^https?:\/\//i.test(raw)) {
    return 'cdn';
  }
  return 'other';
}

export class MediaDiagnosticsStore {
  private enabled: boolean;
  private playbackUrlRequests = 0;
  private cacheHits = 0;
  private duplicateSuppressed = 0;
  private cancellations = 0;
  private retries = 0;
  private authFailures = 0;
  private lastFormat: 'audio' | 'video' | null = null;
  private lastProviderCategory: MediaProviderCategory | null = null;
  private lastStatus: MediaDiagnosticStatus | null = null;
  private lastStartupMs: number | null = null;
  private rangeObserved = false;
  private recentEvents: MediaDiagnosticEvent[] = [];

  constructor(enabled = detectDevMode()) {
    this.enabled = enabled;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  private pushEvent(event: MediaDiagnosticEvent): void {
    if (!this.enabled) return;
    this.lastFormat = event.format;
    this.lastProviderCategory = event.providerCategory;
    this.lastStatus = event.status;
    if (event.rangeObserved) {
      this.rangeObserved = true;
    }
    this.recentEvents.push(event);
    if (this.recentEvents.length > MAX_RECENT_EVENTS) {
      this.recentEvents.shift();
    }
  }

  recordPlaybackRequest(input: {
    format: 'audio' | 'video';
    providerCategory: MediaProviderCategory;
    status: MediaDiagnosticStatus;
    durationMs?: number;
    httpStatus?: number;
    nowMs?: number;
  }): void {
    if (!this.enabled) return;
    if (input.status === 'cache_hit') {
      this.cacheHits += 1;
    } else if (input.status === 'dedup_hit') {
      this.duplicateSuppressed += 1;
    } else if (input.status === 'aborted') {
      this.playbackUrlRequests += 1;
      this.cancellations += 1;
    } else {
      this.playbackUrlRequests += 1;
      if (
        input.status === 'expired' ||
        input.status === 'unauthenticated' ||
        input.status === 'denied'
      ) {
        this.authFailures += 1;
      }
    }
    this.pushEvent({
      at: input.nowMs ?? Date.now(),
      format: input.format,
      providerCategory: input.providerCategory,
      status: input.status,
      ...(typeof input.durationMs === 'number' && Number.isFinite(input.durationMs)
        ? { durationMs: Math.max(0, Math.round(input.durationMs)) }
        : {}),
      ...(typeof input.httpStatus === 'number' ? { httpStatus: input.httpStatus } : {}),
    });
  }

  recordRetry(format: 'audio' | 'video', providerCategory: MediaProviderCategory, nowMs?: number): void {
    if (!this.enabled) return;
    this.retries += 1;
    this.pushEvent({
      at: nowMs ?? Date.now(),
      format,
      providerCategory,
      status: 'expired',
    });
  }

  recordCancellation(format: 'audio' | 'video', providerCategory: MediaProviderCategory, nowMs?: number): void {
    if (!this.enabled) return;
    this.cancellations += 1;
    this.pushEvent({
      at: nowMs ?? Date.now(),
      format,
      providerCategory,
      status: 'aborted',
    });
  }

  recordStartup(durationMs: number, format: 'audio' | 'video', providerCategory: MediaProviderCategory): void {
    if (!this.enabled) return;
    if (Number.isFinite(durationMs) && durationMs >= 0) {
      this.lastStartupMs = Math.round(durationMs);
    }
    this.lastFormat = format;
    this.lastProviderCategory = providerCategory;
  }

  recordRangeObservation(rangeObserved: boolean, transferredBytes?: number): void {
    if (!this.enabled) return;
    if (rangeObserved) {
      this.rangeObserved = true;
    }
    if (this.recentEvents.length > 0 && typeof transferredBytes === 'number' && Number.isFinite(transferredBytes)) {
      const last = this.recentEvents[this.recentEvents.length - 1];
      last.rangeObserved = rangeObserved || last.rangeObserved;
      last.transferredBytes = Math.max(0, Math.round(transferredBytes));
    }
  }

  snapshot(): MediaDiagnosticsSnapshot {
    return {
      enabled: this.enabled,
      playbackUrlRequests: this.playbackUrlRequests,
      cacheHits: this.cacheHits,
      duplicateSuppressed: this.duplicateSuppressed,
      cancellations: this.cancellations,
      retries: this.retries,
      authFailures: this.authFailures,
      lastFormat: this.lastFormat,
      lastProviderCategory: this.lastProviderCategory,
      lastStatus: this.lastStatus,
      lastStartupMs: this.lastStartupMs,
      rangeObserved: this.rangeObserved,
      recentEvents: this.recentEvents.map((e) => ({ ...e })),
    };
  }

  reset(): void {
    this.playbackUrlRequests = 0;
    this.cacheHits = 0;
    this.duplicateSuppressed = 0;
    this.cancellations = 0;
    this.retries = 0;
    this.authFailures = 0;
    this.lastFormat = null;
    this.lastProviderCategory = null;
    this.lastStatus = null;
    this.lastStartupMs = null;
    this.rangeObserved = false;
    this.recentEvents = [];
  }
}

export const mediaDiagnostics = new MediaDiagnosticsStore();
