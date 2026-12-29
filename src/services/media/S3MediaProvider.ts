import type { Episode, MediaRef, PlaybackFormat, UserProfile } from '../../types';
import { fetchApiJson, resolveApiUrl, type ApiJsonResult } from '../api/apiClient';
import {
  classifyProviderCategory,
  mediaDiagnostics,
  type MediaDiagnosticsStore,
} from './mediaDiagnostics';
import type {
  MediaPlaybackResolution,
  MediaProvider,
  MediaUploadMetadata,
} from './MediaProvider';
import { uploadMediaDirectToStorage } from './storageUploadClient';

/**
 * Provider-independent S3-compatible media adapter (Backblaze B2, Cloudflare R2,
 * AWS S3, Wasabi, MinIO) with expiring Gcore CDN signed URL delivery and
 * authenticated proxy streaming fallback.
 *
 * Episodes store ONLY relative object paths (e.g. `audio/story-id/ep-id.mp3`).
 * Never contains hardcoded provider domains or credentials.
 */

export type PlaybackAuthErrorCode =
  | 'expired'
  | 'unauthenticated'
  | 'denied'
  | 'missing'
  | 'rate_limited'
  | 'aborted'
  | 'network'
  | 'unavailable'
  | 'error';

export class PlaybackAuthError extends Error {
  readonly code: PlaybackAuthErrorCode;
  readonly status?: number;
  readonly retryable: boolean;

  constructor(
    message: string,
    code: PlaybackAuthErrorCode,
    options?: { status?: number; retryable?: boolean }
  ) {
    super(message);
    this.name = 'PlaybackAuthError';
    this.code = code;
    this.status = options?.status;
    this.retryable =
      options?.retryable ?? (code === 'expired' || code === 'network');
  }
}

export interface PlaybackUrlRequestOptions {
  forceRefresh?: boolean;
  signal?: AbortSignal;
  accessScope?: string;
}

export interface PlaybackInvalidationTarget {
  episodeId?: string;
  format?: PlaybackFormat;
  uid?: string;
  objectPath?: string;
}

interface PlaybackApiResponse {
  ok?: boolean;
  url?: string;
  expiresAt?: number;
  delivery?: 'cdn_signed' | 'authenticated_proxy_stream';
  mimeType?: string;
  error?: string;
  code?: string;
}

interface CachedPlaybackEntry {
  resolution: MediaPlaybackResolution;
  expiresAt: number;
  episodeId: string | null;
  objectPath: string;
  format: PlaybackFormat;
  uid: string;
}

interface InFlightPlaybackEntry {
  promise: Promise<MediaPlaybackResolution>;
  episodeId: string | null;
  objectPath: string;
  format: PlaybackFormat;
  uid: string;
  controller: AbortController;
  subscribers: number;
  invalidated: boolean;
}

const DEFAULT_PLAYBACK_CACHE_TTL_MS = 4 * 60 * 1000;
const EXPIRY_SAFETY_BUFFER_MS = 45 * 1000;

/**
 * Single-format selector shared across StoryDetailsPage, useAudioPlayer,
 * and VerticalShortsPlayer so the app never prefetches both audio and video
 * simultaneously when only one format is needed.
 */
export function selectPrimaryPlaybackRef(
  formats: {
    audioRef?: MediaRef | null;
    videoRef?: MediaRef | null;
  },
  preferredFormat: PlaybackFormat,
  fallbackRef?: MediaRef | null
): MediaRef | null {
  if (preferredFormat === 'video') {
    return formats.videoRef ?? formats.audioRef ?? fallbackRef ?? null;
  }
  return formats.audioRef ?? fallbackRef ?? formats.videoRef ?? null;
}

export function buildPlaybackCacheKey(
  mediaRef: Pick<MediaRef, 'id' | 'type'>,
  user: Pick<UserProfile, 'uid' | 'role' | 'banned' | 'isDisabled'> | null | undefined,
  episode?: Pick<Episode, 'id'> | null,
  accessScope?: string
): string {
  const format: PlaybackFormat = mediaRef.type === 'video' ? 'video' : 'audio';
  const uid = user?.uid?.trim() || 'guest';
  const role = user?.role?.trim() || 'guest';
  const statusFlags = `${user?.banned ? 'b' : '0'}${user?.isDisabled ? 'd' : '0'}`;
  const epPart = episode?.id?.trim() || 'preview';
  const objPart = mediaRef.id?.trim() || '';
  const scopePart = accessScope?.trim() ? `|scope:${accessScope.trim()}` : '';
  return `uid:${uid}|auth:${role}:${statusFlags}|ep:${epPart}|obj:${objPart}|fmt:${format}${scopePart}`;
}

export function classifyPlaybackAuthError(res: {
  status: number;
  code?: string;
  error?: string;
  unreachable?: boolean;
}): PlaybackAuthError {
  const code = (res.code ?? '').toLowerCase();
  const msg = res.error?.trim() || 'Unable to authorize private media stream right now.';

  if (res.status === 401) {
    if (code.includes('expired') || code.includes('token')) {
      return new PlaybackAuthError(msg, 'expired', { status: 401, retryable: true });
    }
    return new PlaybackAuthError(msg, 'unauthenticated', { status: 401, retryable: false });
  }
  if (res.status === 403 || code === 'no_access' || code === 'account_banned' || code === 'forbidden') {
    return new PlaybackAuthError(msg, 'denied', { status: res.status || 403, retryable: false });
  }
  if (res.status === 404 || code === 'file_not_found' || code === 'episode_not_found') {
    return new PlaybackAuthError(msg, 'missing', { status: res.status || 404, retryable: false });
  }
  if (res.status === 429 || code === 'bandwidth_limit_reached') {
    return new PlaybackAuthError(msg, 'rate_limited', { status: res.status || 429, retryable: false });
  }
  if (res.unreachable || res.status === 0) {
    return new PlaybackAuthError(msg, 'network', { status: res.status || 0, retryable: true });
  }
  return new PlaybackAuthError(msg, 'error', { status: res.status || 500, retryable: false });
}

function createAbortError(message = 'Media authorization request cancelled.'): PlaybackAuthError {
  return new PlaybackAuthError(message, 'aborted', { retryable: false });
}

function awaitWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  onAbort: () => void
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    onAbort();
    return Promise.reject(createAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    const handleAbort = () => {
      onAbort();
      reject(createAbortError());
    };
    signal.addEventListener('abort', handleAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', handleAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', handleAbort);
        reject(err);
      }
    );
  });
}

function matchesTarget(
  meta: { episodeId: string | null; objectPath: string; format: PlaybackFormat; uid: string },
  target?: PlaybackInvalidationTarget
): boolean {
  if (!target) return true;
  if (target.episodeId && meta.episodeId !== target.episodeId) return false;
  if (target.format && meta.format !== target.format) return false;
  if (target.uid && meta.uid !== target.uid) return false;
  if (target.objectPath && meta.objectPath !== target.objectPath) return false;
  return true;
}

export interface S3PlaybackControllerDeps {
  fetchJson?: (path: string, init?: RequestInit) => Promise<ApiJsonResult<PlaybackApiResponse>>;
  resolveUrl?: (rawPath: string) => string;
  nowMs?: () => number;
  diagnostics?: MediaDiagnosticsStore;
}

/**
 * Runtime-independent playback URL cache & in-flight deduplication coordinator.
 * Guarantees:
 * - Concurrent identical requests share one backend POST /api/storage/playback-url.
 * - Different users, episodes, exact object paths, formats, or auth states NEVER collide.
 * - Invalidation (logout, account switch, episode replace/delete) clears BOTH cached URLs
 *   and in-flight promises so stale responses can never repopulate the cache.
 * - AbortSignal cancels unsubscribed callers cleanly; underlying fetch aborts only when
 *   all subscribers cancel.
 * - Signed URLs are kept strictly in JS memory — never persisted to localStorage/IndexedDB/SW.
 */
export function createS3PlaybackController(deps: S3PlaybackControllerDeps = {}) {
  const fetchJsonImpl =
    deps.fetchJson ??
    ((path: string, init?: RequestInit) => fetchApiJson<PlaybackApiResponse>(path, init));
  const resolveUrlImpl =
    deps.resolveUrl ?? ((rawPath: string) => (rawPath.startsWith('/') ? resolveApiUrl(rawPath) : rawPath));
  const nowImpl = deps.nowMs ?? (() => Date.now());
  const diagnostics = deps.diagnostics ?? mediaDiagnostics;

  const playbackUrlCache = new Map<string, CachedPlaybackEntry>();
  const inFlightPlaybackRequests = new Map<string, InFlightPlaybackEntry>();

  function invalidate(target?: string | PlaybackInvalidationTarget, format?: PlaybackFormat): void {
    const normalized: PlaybackInvalidationTarget | undefined =
      typeof target === 'string'
        ? { episodeId: target, ...(format ? { format } : {}) }
        : target;

    for (const [key, entry] of playbackUrlCache.entries()) {
      if (matchesTarget(entry, normalized)) {
        playbackUrlCache.delete(key);
      }
    }
    for (const [key, entry] of inFlightPlaybackRequests.entries()) {
      if (matchesTarget(entry, normalized)) {
        entry.invalidated = true;
        inFlightPlaybackRequests.delete(key);
        try {
          entry.controller.abort();
        } catch {
          // Ignore abort errors
        }
      }
    }
  }

  async function getPlaybackUrl(
    mediaRef: MediaRef,
    user: UserProfile | null,
    episode?: Episode,
    options?: PlaybackUrlRequestOptions
  ): Promise<MediaPlaybackResolution> {
    const format: PlaybackFormat = mediaRef.type === 'video' ? 'video' : 'audio';
    if (options?.signal?.aborted) {
      diagnostics.recordCancellation(format, 'other', nowImpl());
      throw createAbortError();
    }

    const uid = user?.uid?.trim() || 'guest';
    const episodeId = episode?.id?.trim() || null;
    const objectPath = mediaRef.id.trim();
    const cacheKey = buildPlaybackCacheKey(mediaRef, user, episode, options?.accessScope);
    const now = nowImpl();

    if (!options?.forceRefresh) {
      const cached = playbackUrlCache.get(cacheKey);
      if (cached && cached.expiresAt > now + EXPIRY_SAFETY_BUFFER_MS) {
        const providerCategory = classifyProviderCategory({
          url: cached.resolution.url,
          provider: cached.resolution.provider,
        });
        diagnostics.recordPlaybackRequest({
          format,
          providerCategory,
          status: 'cache_hit',
          nowMs: now,
        });
        return cached.resolution;
      }
      if (cached) {
        playbackUrlCache.delete(cacheKey);
      }

      const existing = inFlightPlaybackRequests.get(cacheKey);
      if (existing && !existing.invalidated) {
        existing.subscribers += 1;
        diagnostics.recordPlaybackRequest({
          format,
          providerCategory: 'other',
          status: 'dedup_hit',
          nowMs: now,
        });
        return awaitWithSignal(existing.promise, options?.signal, () => {
          existing.subscribers -= 1;
          diagnostics.recordCancellation(format, 'other', nowImpl());
          if (existing.subscribers <= 0 && !existing.invalidated) {
            existing.invalidated = true;
            if (inFlightPlaybackRequests.get(cacheKey) === existing) {
              inFlightPlaybackRequests.delete(cacheKey);
            }
            try {
              existing.controller.abort();
            } catch {
              // Ignore abort errors
            }
          }
        });
      }
    } else {
      invalidate({
        episodeId: episodeId ?? undefined,
        objectPath,
        format,
        uid,
      });
    }

    const controller = new AbortController();
    const startedAt = nowImpl();

    const entry: InFlightPlaybackEntry = {
      promise: Promise.resolve(null as unknown as MediaPlaybackResolution),
      episodeId,
      objectPath,
      format,
      uid,
      controller,
      subscribers: 1,
      invalidated: false,
    };

    const requestPromise = (async (): Promise<MediaPlaybackResolution> => {
      const payload = episodeId
        ? { episodeId, format }
        : { objectPath, format };

      let res: ApiJsonResult<PlaybackApiResponse>;
      try {
        res = await fetchJsonImpl('/api/storage/playback-url', {
          method: 'POST',
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
      } catch (err) {
        if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
          diagnostics.recordPlaybackRequest({
            format,
            providerCategory: 'other',
            status: 'aborted',
            durationMs: nowImpl() - startedAt,
            nowMs: nowImpl(),
          });
          throw createAbortError();
        }
        diagnostics.recordPlaybackRequest({
          format,
          providerCategory: 'other',
          status: 'error',
          durationMs: nowImpl() - startedAt,
          nowMs: nowImpl(),
        });
        throw new PlaybackAuthError(
          'Unable to reach media authorization service.',
          'network',
          { retryable: true }
        );
      }

      if (controller.signal.aborted || entry.invalidated) {
        throw createAbortError();
      }

      if (!res.ok || !res.data?.url) {
        const authErr = classifyPlaybackAuthError({
          status: res.status,
          code: res.code ?? res.data?.code,
          error: res.error ?? res.data?.error,
          unreachable: res.unreachable,
        });
        diagnostics.recordPlaybackRequest({
          format,
          providerCategory: 'other',
          status:
            authErr.code === 'expired'
              ? 'expired'
              : authErr.code === 'unauthenticated'
                ? 'unauthenticated'
                : authErr.code === 'denied'
                  ? 'denied'
                  : authErr.code === 'missing'
                    ? 'missing'
                    : authErr.code === 'rate_limited'
                      ? 'rate_limited'
                      : 'error',
          httpStatus: res.status || undefined,
          durationMs: nowImpl() - startedAt,
          nowMs: nowImpl(),
        });
        throw authErr;
      }

      const rawUrl = res.data.url;
      const resolvedUrl = resolveUrlImpl(rawUrl);
      const completedAt = nowImpl();
      const expiresAt =
        typeof res.data.expiresAt === 'number' && Number.isFinite(res.data.expiresAt)
          ? res.data.expiresAt
          : completedAt + DEFAULT_PLAYBACK_CACHE_TTL_MS;

      const resolution: MediaPlaybackResolution = {
        url: resolvedUrl,
        mimeType: res.data.mimeType || (format === 'video' ? 'video/mp4' : 'audio/mpeg'),
        provider: 's3',
        isSimulatedMedia: false,
        isProductionProtected: true,
        expiresAt: res.data.expiresAt,
        label:
          res.data.delivery === 'cdn_signed'
            ? 'Protected Fast Stream'
            : 'Protected Private Stream',
      };

      // Guard against stale/invalidated responses writing into cache
      if (
        !entry.invalidated &&
        !controller.signal.aborted &&
        inFlightPlaybackRequests.get(cacheKey) === entry
      ) {
        playbackUrlCache.set(cacheKey, {
          resolution,
          expiresAt,
          episodeId,
          objectPath,
          format,
          uid,
        });
      }

      diagnostics.recordPlaybackRequest({
        format,
        providerCategory: classifyProviderCategory({
          delivery: res.data.delivery,
          url: resolvedUrl,
          provider: 's3',
        }),
        status: 'ok',
        httpStatus: res.status || 200,
        durationMs: completedAt - startedAt,
        nowMs: completedAt,
      });

      return resolution;
    })();

    entry.promise = requestPromise;
    inFlightPlaybackRequests.set(cacheKey, entry);

    const cleanup = () => {
      if (inFlightPlaybackRequests.get(cacheKey) === entry) {
        inFlightPlaybackRequests.delete(cacheKey);
      }
    };
    requestPromise.then(cleanup, cleanup);

    return awaitWithSignal(requestPromise, options?.signal, () => {
      entry.subscribers -= 1;
      diagnostics.recordCancellation(format, 'other', nowImpl());
      if (entry.subscribers <= 0 && !entry.invalidated) {
        entry.invalidated = true;
        cleanup();
        try {
          entry.controller.abort();
        } catch {
          // Ignore abort errors
        }
      }
    });
  }

  return {
    getPlaybackUrl,
    invalidate,
    getCacheSize: () => playbackUrlCache.size,
    getInFlightSize: () => inFlightPlaybackRequests.size,
  };
}

const defaultPlaybackController = createS3PlaybackController();

export function invalidatePlaybackUrlCache(
  target?: string | PlaybackInvalidationTarget,
  format?: PlaybackFormat
): void {
  defaultPlaybackController.invalidate(target, format);
}

export class S3MediaProvider implements MediaProvider {
  readonly providerType = 's3' as const;
  readonly displayName = 'Protected Media Storage';
  readonly isImplemented = true;
  readonly isProductionProtected = true;

  async checkAccess(
    _mediaRef: MediaRef,
    user: UserProfile | null,
    episode?: Episode
  ): Promise<boolean> {
    if (!episode) return true;
    if ((episode.priceCoins ?? 0) <= 0) return true;
    return Boolean(user && !user.banned && !user.isDisabled);
  }

  async getPlaybackUrl(
    mediaRef: MediaRef,
    user: UserProfile | null,
    episode?: Episode,
    options?: PlaybackUrlRequestOptions
  ): Promise<MediaPlaybackResolution> {
    return defaultPlaybackController.getPlaybackUrl(mediaRef, user, episode, options);
  }

  async upload(file: File, metadata?: MediaUploadMetadata): Promise<MediaRef> {
    if (!metadata?.storyId) {
      throw new Error('storyId is required for direct cloud media uploads.');
    }
    const category =
      file.type.startsWith('video/') || /\.(mp4|webm)$/i.test(file.name)
        ? 'video'
        : 'audio';
    const result = await uploadMediaDirectToStorage({
      file,
      storyId: metadata.storyId,
      episodeId: metadata.episodeId,
      category,
      purpose: 'episode',
    });
    if (metadata.episodeId) {
      invalidatePlaybackUrlCache(metadata.episodeId, category);
    }
    return result.mediaRef;
  }
}
