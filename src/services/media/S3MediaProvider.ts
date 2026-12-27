import type { Episode, MediaRef, UserProfile } from '../../types';
import { fetchApiJson, resolveApiUrl } from '../api/apiClient';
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
interface CachedPlaybackEntry {
  resolution: MediaPlaybackResolution;
  expiresAt: number;
}

const DEFAULT_PLAYBACK_CACHE_TTL_MS = 4 * 60 * 1000;
const EXPIRY_SAFETY_BUFFER_MS = 45 * 1000;
const playbackUrlCache = new Map<string, CachedPlaybackEntry>();
const inFlightPlaybackRequests = new Map<string, Promise<MediaPlaybackResolution>>();

function buildPlaybackCacheKey(mediaRef: MediaRef, episode?: Episode): string {
  const format = mediaRef.type === 'video' ? 'video' : 'audio';
  const idPart = episode?.id ? `ep:${episode.id}` : `obj:${mediaRef.id}`;
  return `${idPart}:${format}`;
}

export function invalidatePlaybackUrlCache(episodeId?: string, format?: 'audio' | 'video'): void {
  if (!episodeId) {
    playbackUrlCache.clear();
    return;
  }
  if (format) {
    playbackUrlCache.delete(`ep:${episodeId}:${format}`);
    return;
  }
  playbackUrlCache.delete(`ep:${episodeId}:audio`);
  playbackUrlCache.delete(`ep:${episodeId}:video`);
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
    _user: UserProfile | null,
    episode?: Episode,
    options?: { forceRefresh?: boolean }
  ): Promise<MediaPlaybackResolution> {
    const format = mediaRef.type === 'video' ? 'video' : 'audio';
    const cacheKey = buildPlaybackCacheKey(mediaRef, episode);

    if (!options?.forceRefresh) {
      const cached = playbackUrlCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now() + EXPIRY_SAFETY_BUFFER_MS) {
        return cached.resolution;
      }
      const existingPromise = inFlightPlaybackRequests.get(cacheKey);
      if (existingPromise) {
        return existingPromise;
      }
    } else {
      playbackUrlCache.delete(cacheKey);
    }

    const requestPromise = (async (): Promise<MediaPlaybackResolution> => {
      const payload = episode?.id
        ? { episodeId: episode.id, format }
        : { objectPath: mediaRef.id, format };

      const res = await fetchApiJson<{
        ok?: boolean;
        url?: string;
        expiresAt?: number;
        delivery?: 'cdn_signed' | 'authenticated_proxy_stream';
        mimeType?: string;
        error?: string;
      }>('/api/storage/playback-url', {
        method: 'POST',
        body: JSON.stringify(payload),
      });

      if (!res.ok || !res.data?.url) {
        throw new Error(
          res.error || res.data?.error || 'Unable to authorize private media stream right now.'
        );
      }

      const rawUrl = res.data.url;
      const resolvedUrl = rawUrl.startsWith('/') ? resolveApiUrl(rawUrl) : rawUrl;
      const expiresAt =
        typeof res.data.expiresAt === 'number' && Number.isFinite(res.data.expiresAt)
          ? res.data.expiresAt
          : Date.now() + DEFAULT_PLAYBACK_CACHE_TTL_MS;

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

      playbackUrlCache.set(cacheKey, { resolution, expiresAt });
      return resolution;
    })();

    inFlightPlaybackRequests.set(cacheKey, requestPromise);
    try {
      return await requestPromise;
    } finally {
      inFlightPlaybackRequests.delete(cacheKey);
    }
  }

  async upload(file: File, metadata?: MediaUploadMetadata): Promise<MediaRef> {
    if (!metadata?.storyId) {
      throw new Error('storyId is required for direct cloud media uploads.');
    }
    const category = file.type.startsWith('video/') || /\.(mp4|webm)$/i.test(file.name)
      ? 'video'
      : 'audio';
    const result = await uploadMediaDirectToStorage({
      file,
      storyId: metadata.storyId,
      episodeId: metadata.episodeId,
      category,
      purpose: 'episode',
    });
    return result.mediaRef;
  }
}
